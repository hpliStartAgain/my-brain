---
title: "04 epoll 深度解析——事件驱动 IO 的内核实现"
date: 2026-12-21
tags: [Linux, 网络, 内核, 性能优化]
keywords: [epoll, eventpoll, epitem, eppoll_entry, 红黑树, 就绪链表, LT, ET, EPOLLONESHOT, EPOLLEXCLUSIVE, 惊群, ep_poll_callback, select, poll, C10K]
aliases: [epoll 内核实现, epoll 红黑树与就绪链表, LT 与 ET 的区别, epoll 惊群, 事件驱动 IO 原理]
---

# 04 epoll 深度解析——事件驱动 IO 的内核实现

**摘要：**

在上一篇文章里，我们沿着 `sk_data_ready()` 与 `sk_write_space()` 的回调链看清了 socket 如何唤醒等待它的人，而一个服务进程往往要同时等待上万条连接，今天这篇文章就打开 Linux 给这个问题的答案：epoll。我们先把 select 与 poll 在每次调用里反复支付的三重成本算清楚，再拆开 `eventpoll` 实例中的红黑树、就绪链表与等待队列如何分工，沿着 `epoll_ctl()` 把哨兵挂进 socket 的等待队列，沿着 `sk_data_ready()`、`ep_poll_callback()` 与 `epoll_wait()` 走完一次事件从软中断到用户态的完整旅程，然后解释 LT 与 ET 在收割环节的分岔、`EPOLLONESHOT` 与 `EPOLLEXCLUSIVE` 各自修饰的语义，最后落到 fd 生命周期、惊群、Nginx、Redis、Netty 与 Go netpoller 的使用边界。读完之后，你应当能回答两个问题：第一，epoll 为什么把等待成本从监听数降到了就绪数；第二，LT 与 ET、ONESHOT、EXCLUSIVE 与关闭语义分别在什么条件下成立，应用在注册、收割、关闭与多线程共享这四个环节需要遵守哪些纪律，才能拿到这份收益而不掉进它的陷阱。

## 从 select 的三重税说起：为什么需要 epoll

在上一篇文章中，我为你详细讲解了 `struct sock` 的嵌套结构、收发缓冲区的内存记账，以及阻塞与非阻塞在等待队列上的分岔，也留下了一个没有正面回答的问题：当一条连接上的数据到达时，内核怎样把一个睡眠的进程叫醒，而当一个进程同时等待上万条连接时，又该把唤醒投递给谁。今天这篇文章的主角 epoll，正是 Linux 对「一次等待很多条连接」这个问题给出的内核级答案。

把时间拨回 1999 年，工程师 Dan Kegel 在《The C10K Problem》中系统梳理了单机同时服务一万个客户端时遇到的瓶颈，其中线程模型的内存与调度开销、事件模型的系统调用与集合扫描成本，构成了后来高性能服务器演进的两条主线。线程模型要为每条连接保留栈与上下文，连接数上万之后仅线程栈就能吃掉数 GB 内存，而调度器在万级线程之间切换的成本也会把吞吐拖垮，于是工程师们把目光转向了单线程或少量线程管理大量连接的多路复用接口。

最早被广泛使用得多路复用接口是 BSD 时代延续下来的 `select()`，它的调用形态决定了它的全部性能特征，也决定了它在万级连接面前必然触到天花板。下面这段代码把 select 的典型用法压缩成了几行，你可以看到集合的准备、内核的调用与结果的遍历各占了一段。

```c
fd_set rfds;
FD_ZERO(&rfds);
for (int fd = 0; fd < maxfd + 1; fd++)
    FD_SET(fd, &rfds);                         /* 每轮重新准备整张位图 */
int nready = select(maxfd + 1, &rfds, NULL, NULL, NULL);
for (int fd = 0; fd < maxfd + 1; fd++)
    if (FD_ISSET(fd, &rfds)) handle(fd);       /* 每轮遍历全部 fd 找就绪项 */
```

这段代码里第一笔成本是拷贝税，`fd_set` 是一张按位表示描述符的位图，每次调用 `select()` 都要把整张位图从用户态拷进内核，内核再把它改写成结果集拷回用户态，而且返回后的位图已经面目全非，应用下一轮必须重新 `FD_ZERO` 并逐个 `FD_SET` 重建。对一万条连接来说，每轮循环都要搬运并重建一千多个字节的集合，其中绝大多数位在绝大多数时刻都是零，这笔开销与真正发生的事件数毫无关系。

第二笔成本是上限税，`fd_set` 的长度由编译期常量 `FD_SETSIZE` 决定，glibc 的头文件把它定成了 1024，这意味着 select 一次至多只能关注 1024 个描述符，无论进程自己的 `RLIMIT_NOFILE` 开到了几千还是几十万。这个上限写死在用户态类型里，想改大就要重新编译 libc 以及依赖它的整条工具链，于是早期服务器为了绕开它，不得不拆成多个进程或线程各管一段位图。

第三笔成本是扫描税，也是三笔里最致命的一笔，内核的 `do_select()` 会按照描述符编号从零遍历到 `maxfd`，对每个置位的描述符调用一次 `vfs_poll()` 去询问它当前是否就绪，一万条连接哪怕只有两条有数据，内核也要把一万个文件对象的 `poll` 回调从头问一遍。也就是说 select 的时间复杂度是 O(全部监听数)，且这笔扫描税在每次调用里都要完整支付，事件越稀疏、连接数越大，浪费在无效询问上的比例就越高。

poll 在 1997 年前后进入 Linux，对 select 的前两笔成本做了直接修正，它用 `struct pollfd` 数组替代位图，数组长度由应用自己决定，不再受 `FD_SETSIZE` 约束，同时把就绪结果直接写回每个元素的 `revents` 字段，应用不需要在返回后重建一张结果图。下面这段代码展示了 poll 的典型形态，注意数组本身仍然要在每次调用时交给内核。

```c
struct pollfd fds[MAX_CONN];
for (int i = 0; i < n; i++) {
    fds[i].fd = conns[i];
    fds[i].events = POLLIN;
    fds[i].revents = 0;
}
int nready = poll(fds, n, -1);
for (int i = 0; i < n; i++)
    if (fds[i].revents & POLLIN) handle(fds[i].fd);
```

poll 把监听上限从编译期常量变成了内存与 `RLIMIT_NOFILE` 约束，接口也更接近现代系统调用的形态，但它没有触碰第三笔成本，内核的 `do_poll()` 依然要遍历整个 `pollfd` 数组，对每个描述符调用一次 `vfs_poll()`，然后线性扫描 `revents`。更关键的是，它保留了「每次调用都全量提交监听集合」这个结构性习惯，应用与内核之间的对话仍然是：应用每轮重新陈述一遍「我在等这些 fd」，内核每轮从头确认一遍「这些 fd 里谁好了」。

对一条长连接来说，「我在等它」这件事在两次事件之间几乎从不改变，连接建立时登记一次，连接关闭时注销一次，中间可能几小时没有新状态，应用反复陈述与内核反复确认都是纯粹的重复劳动。epoll 的设计者把这个问题倒过来问：能不能让内核记住监听关系，并在事件发生的第一现场由协议栈顺手把就绪项记到一个小本子上，应用每次只需要翻开小本子收割已经就绪的条目，而不用与那一万个没有动静的连接发生任何关系。

epoll 的三个接口正是这个思路的产物，`epoll_create1()` 创建一个常驻内核的实例并返回一个文件描述符，`epoll_ctl()` 在连接生命周期事件里增删改监听项，`epoll_wait()` 只负责等待并收割已经就绪的条目，三者的分工把一次性登记与按需收割拆成了两笔独立的账。**epoll 把多路复用从查询式改造成了订阅式。** 这里的订阅不是用户态的框架概念，而是内核里的一个真实对象：监听关系挂在 `eventpoll` 实例上，事件到达时由回调函数主动把条目推入就绪链表，等待者只要从链表上取结果。

epoll 由 Davide Libenzi 在 2002 年开发并进入 Linux 2.5.44，随后随 2.6 内核成为事实标准，它的接口形态与同时期的 kqueue 类似，但实现细节深深地嵌进了 Linux 的文件对象、等待队列与内存分配器。从成本模型上看，`epoll_ctl()` 的增删改是一次红黑树操作，复杂度是 O(log n)，只在连接建立或关闭时发生；`epoll_wait()` 的成本是 O(就绪数)，每次只复制真正就绪的 `epoll_event`；监听关系不变化时，主干路径上没有任何全量提交。

这份便宜并不是白来的，每个被监听的 fd 都要在内核里分配一个 `epitem` 和一个 `eppoll_entry`，几十万个监听项意味着几十 MB 的内核内存，而且每个用户还要受 `/proc/sys/fs/epoll/max_user_watches` 的限额约束，超出时会收到 `ENOSPC`。内核把这个默认上限估算为低端内存的 4% 除以单个监听项的成本，按 64 位机器上一个监听项约两百字节计算，几十万监听项是常规范围，百万级就要结合内存与限额一起规划。

把查询式与订阅式的差别画成流程图，你会更容易看清楚成本到底被挪到了哪一步。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph Q["查询式：select 与 poll"]
        direction TB
        A1["应用每轮提交全部 fd"] --> A2["内核逐个调用 poll 方法<br/>成本 O(全部监听数)"]
        A2 --> A3["返回全量结果<br/>应用线性扫描找回就绪项"]
    end
    subgraph S["订阅式：epoll"]
        direction TB
        B1["连接建立时 epoll_ctl 登记一次"] --> B2["事件到达时回调挂入就绪链表"]
        B2 --> B3["epoll_wait 只收割就绪项<br/>成本 O(就绪数)"]
    end

    classDef query fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef sub fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class A1,A2,A3 query
    class B1,B2,B3 sub
```

如上图所示，查询式的成本随监听总数线性增长，订阅式的成本随事件数量线性增长，两者在「监听一万条、活跃两条」的画像下会拉开数量级的差距；但请留意右下角的两个动作，它们也是 epoll 全部复杂度的来源，因为把通知交给回调之后，就必须回答谁在挂链、挂到哪条链表、什么条件下重新挂链这些新问题。

把三种接口放在同一张表里对照，可以把接口差异与结构差异分开看清楚。

| 维度 | select | poll | epoll |
| :--- | :--- | :--- | :--- |
| 监听上限 | `FD_SETSIZE`，通常 1024 | 受内存与 `RLIMIT_NOFILE` 约束 | 受内存与 `max_user_watches` 约束 |
| 集合传递 | 每次拷入拷出并重建位图 | 每次拷入整个数组 | 登记一次，实例常驻内核 |
| 内核遍历 | 全量扫描全部 fd | 全量扫描全部 pollfd | 只处理就绪链表上的条目 |
| 结果返回 | 修改后的位图 | 每个元素的 revents | 只返回就绪的 `epoll_event` |
| 生命周期 | 调用无状态 | 调用无状态 | 实例与监听项有状态，需显式销毁 |

这张表格里前两行的差异是接口层面的改良，最后两行才是结构层面的分野，epoll 并不是把扫描写得更快，而是把扫描这件事从每次调用的主干路径上整个取消了；也正因为监听关系变成了内核里的持久状态，应用必须承担登记与注销的责任，任何忘记 `EPOLL_CTL_DEL`、忘记关闭 epfd、或者把 fd 复制出多份引用的错误，都会在这里留下后果。

一个最小的 epoll 服务骨架可以用十几行写出来，刚好把三个接口的调用顺序串在一起，你可以对照前面的讨论看每一步落在哪里。

```c
int epfd = epoll_create1(EPOLL_CLOEXEC);
int lfd = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
bind(lfd, ...);
listen(lfd, 128);

struct epoll_event ev = { .events = EPOLLIN, .data.fd = lfd };
epoll_ctl(epfd, EPOLL_CTL_ADD, lfd, &ev);

struct epoll_event events[1024];
for (;;) {
    int n = epoll_wait(epfd, events, 1024, -1);
    for (int i = 0; i < n; i++)
        dispatch(events[i]);
}
```

这段代码里 `epoll_create1()` 分配的是内核实例，`epoll_ctl()` 把监听 fd 挂进实例，`epoll_wait()` 在就绪项出现时返回数量并把事件填进数组，应用只对返回的条目逐一处理；至于连接建立以后把新 fd 用 `EPOLL_CTL_ADD` 加进来、连接关闭时用 `EPOLL_CTL_DEL` 摘掉，都属于后面要展开的生命周期管理。

需要澄清一个常见的误解，epoll 并没有让读写本身变快，一次就绪事件之后你仍然要调用 `read()` 或 `write()` 去搬数据，**epoll 省掉的是「找出谁就绪」这一步里的全量提交与全量扫描。** 正因如此，`epoll_wait()` 返回一个就绪 fd 之后的应用层处理方式，以及 `maxevents` 与单轮处理时长的设置，会直接决定事件循环的健康度，这部分我会在第五章结合观测手段收束。

epoll 也不是异步 IO，`epoll_wait()` 本身是同步阻塞的，它等待的是「至少一个 fd 就绪」这个条件，拿到就绪列表之后仍需应用自己发起读写，若读写没有完成，应用还要再次回到 `epoll_wait()`。真正把提交与完成解耦的是 `io_uring` 这一类异步接口，`epoll` 与 `io_uring` 的关系更像是两个不同时代的等待原语，前者把扫描从等待里去掉，后者把系统调用本身也批量化，这条演进线我会在 [[Linux/网络协议栈与套接字/08 高性能网络编程——io_uring 网络、SO_REUSEPORT 与多队列 NIC|高性能网络编程]] 里继续展开。

从接口演进的角度看，`epoll_create1()` 的 `EPOLL_CLOEXEC` 是必须记住的细节，它让 epfd 在 `exec()` 之后自动关闭，避免子进程意外继承一个带着全部监听关系的实例；`epoll_pwait()` 则允许在等待期间屏蔽信号，`epoll_pwait2()` 在 Linux 5.11 之后把超时精度从毫秒提升到了纳秒，这些接口变化不影响核心机制，但在写底层框架时值得知道。

能被 epoll 有效监听的对象也必须实现 `poll` 语义并提供等待队列，socket、pipe、eventfd、timerfd、signalfd 与 epoll fd 本身都满足这个条件，而普通文件通常没有有意义的 poll 事件，某些文件系统虽然会让它返回可读，结果却是每次 `epoll_wait()` 都被立刻唤醒，把事件循环变成 CPU 空转。理解了订阅式的基本形态，接下来我们就走进 `eventpoll` 实例，看看内核究竟用哪些数据结构把这份订阅关系记下来。

## eventpoll 的三件家当：红黑树、就绪链表与等待队列

`epoll_create1()` 在内核里做的工作并不复杂，它先分配一个 `struct eventpoll` 实例，再用 `anon_inode_getfile()` 创建匿名的 inode 与 `struct file`，把 `eventpoll` 放进 `file->private_data`，最后通过 `fd_install()` 把这个文件装进进程的描述符表。下面这段节选省略了错误处理与安全钩子，保留了从系统调用到文件对象的骨架。

```c
SYSCALL_DEFINE1(epoll_create1, int, flags)
{
    return do_epoll_create(flags);
}

static int do_epoll_create(int flags)
{
    struct eventpoll *ep;
    struct file *file;

    ep_alloc(&ep);                                   /* 分配 eventpoll 实例 */
    file = anon_inode_getfile("[eventpoll]", &eventpoll_fops, ep,
                              O_RDWR | (flags & EPOLL_CLOEXEC));
    fd_install(fd, file);
    return fd;
}
```

这段代码说明了一件容易被忽略的事：epoll 实例本身也是一个文件描述符，它的生命周期由文件对象的引用计数管理，它的事件语义由 `eventpoll_fops` 实现，它的私有数据是那个 `eventpoll` 实例。既然它是 fd，Unix 文件语义里的 `close()`、引用计数、`exec()` 与跨进程传递就全部自动适用，这让 epoll 实例可以被 `fork()` 继承、可以通过 `SCM_RIGHTS` 传给另一个进程，也可以被塞进另一个 epoll 实例里当作被监听对象。

`eventpoll` 实例的三件家当在结构定义里一目了然，下面是对 Linux 6.6 `fs/eventpoll.c` 的简化节选，字段顺序做了调整，注释标出每个字段在机制里的角色。

```c
struct eventpoll {
    struct mutex mtx;             /* 串行化 ctl 操作与事件收割 */
    spinlock_t lock;              /* 保护就绪链表与溢出链表 */
    wait_queue_head_t wq;         /* epoll_wait 调用者睡眠的等待队列 */
    wait_queue_head_t poll_wait;  /* 嵌套 epoll 时供外层 poll 使用 */
    struct list_head rdllist;     /* 就绪链表：epitem 的 list_head */
    struct rb_root_cached rbr;    /* 红黑树根：全部监听项按 key 排序 */
    struct epitem *ovflist;       /* 扫描就绪链表期间新到事件的暂存链表 */
    struct user_struct *user;     /* 用于 max_user_watches 记账 */
    struct file *file;            /* 匿名 inode 对应的 file */
};
```

这五个核心字段各有一个明确职责：`rbr` 是按文件与 fd 排序的红黑树，负责记住全部订阅关系；`rdllist` 是一条只挂就绪项的双向链表，负责通知哪些订阅此刻有事件；`wq` 是 `epoll_wait()` 调用者睡眠的队列，负责在没有就绪项时让出 CPU；`ovflist` 是扫描期间的临时链表，负责处理「一边往用户态拷事件、一边又有新事件到达」的并发；`poll_wait` 则服务于 epoll 嵌套 epoll 的场景，让外层实例能够被内层实例的 `poll` 回调唤醒。

红黑树上的每个节点是一个 `struct epitem`，它把「一个被监听的文件」与「它属于哪个 epoll 实例、关心什么事件」绑在一起，下面是对 6.6 版本的简化。

```c
struct epitem {
    union {
        struct rb_node rbn;       /* 红黑树节点 */
        struct rcu_head rcu;      /* 释放时走 RCU */
    };
    struct list_head rdllink;     /* 就绪链表节点 */
    struct epitem *next;          /* 扫描溢出链表节点 */
    struct epoll_filefd ffd;      /* 被监听文件：file 指针 + fd 整数 */
    struct eppoll_entry *pwqlist; /* 挂在目标文件等待队列上的哨兵链表 */
    struct eventpoll *ep;         /* 所属的 eventpoll 实例 */
    struct hlist_node fllink;     /* 挂进 file->f_ep 的链表节点 */
    struct epoll_event event;     /* 应用关心的事件掩码与 data 联合体 */
};
```

`ffd` 把 `struct file *` 与 fd 整数一起作为红黑树的键，这个细节是理解 epoll 生命周期语义的钥匙。epoll 真正监听的是那个打开文件描述（open file description），而不是整数形式的文件描述符，因为文件对象才是承载 socket 与等待队列的实体；但同一个文件对象可以通过 `dup()`、`fork()` 或 `SCM_RIGHTS` 被多个 fd 引用，所以键里又保留了 fd 编号，用来区分同一文件上的不同登记项，也用来在 `fdinfo` 里把监听关系打印出来。

`epitem` 自己并不直接挂到 socket 的等待队列上，中间还隔着一个 `struct eppoll_entry`，它是 epoll 安装在目标文件等待队列上的「哨兵」，下面是对它的简化。

```c
struct eppoll_entry {
    wait_queue_entry_t wait;      /* 真正挂进等待队列的等待项 */
    wait_queue_head_t *whead;     /* 目标文件所在的等待队列头 */
    struct epitem *base;          /* 指回对应的 epitem */
    struct eppoll_entry *next;    /* 挂在 epitem->pwqlist 上 */
};
```

一个 epitem 可能对应多个 `eppoll_entry`，因为一次 `poll` 调用可能向多个等待队列注册回调，socket 通常会注册在 `sk->sk_wq` 上；每个 `eppoll_entry` 的 `wait.func` 被设置为 `ep_poll_callback`，`wait.entry` 则通过 `add_wait_queue()` 链进目标文件的等待队列。这样一来，当协议栈遍历等待队列唤醒等待者时，epoll 就作为一个普通的等待项被一起遍历到，协议栈完全不需要知道 epoll 的存在。

把这三层结构的关系画出来，`eventpoll` 的骨架就很直观了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    EP["eventpoll 实例"] --> RB["红黑树 rbr<br/>全部 epitem 按 file 与 fd 排序"]
    EP --> RD["就绪链表 rdllist<br/>已发生事件的 epitem"]
    EP --> WQ["等待队列 wq<br/>睡眠的 epoll_wait 调用者"]
    RB --> EPI["epitem<br/>fd、events、data、file 指针"]
    EPI --> PEE["eppoll_entry<br/>wait.func = ep_poll_callback"]
    PEE --> SQ["目标文件等待队列<br/>如 socket 的 sk_wq"]
    SQ -.->|"数据到达时遍历等待项"| CB["ep_poll_callback"]
    CB -.->|"幂等挂入"| RD
    RD -.->|"非空时 wake_up"| WQ

    classDef core fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef ready fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef wait fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    class EP,EPI,PEE core
    class RD,CB ready
    class WQ,SQ wait
```

如上图所示，**红黑树是登记册，就绪链表是传菜口，等待队列是叫号器**，三者分别对应 `epoll_ctl()`、事件回调与 `epoll_wait()` 三个接口；`eppoll_entry` 是 epoll 插进目标文件等待队列里的接口件，它让协议栈的唤醒路径不需要任何改动就能把事件送到 `eventpoll` 手里。

为什么登记册要选红黑树，而不是哈希表或者链表，这个选择要和操作负载一起来看。监听项的操作集中在连接建立与关闭时的插入、删除，以及查找去重与定位，发生在事件路径上的只有「查找到 epitem」这一步，红黑树让插入、删除、查找都稳定在 O(log n)，十万个监听项的树高也不过十几层，而且最坏情况有界，不像哈希表需要在扩容时承担再哈希的停顿与内存翻倍。

内核还要为「可预测」买单，`epitem` 与 `eppoll_entry` 都从专用的 slab 缓存 `epi_cache` 与 `pwq_cache` 分配，节点尺寸固定，监听项增加多少内存就增长多少，不会出现某个时刻哈希表容量翻倍导致整机内存抖动。对一个要服务百万级并发、同时还要保证尾延迟可控的系统来说，平均更快而最坏不可控的结构，往往不如平均稍慢但行为稳定的结构，红黑树在这个语境里就是后者。

就绪链表的选择则完全相反，它追求的是收割时的零扫描，所以只用一条双向链表，而且用 `ep_is_linked()` 保证同一个 `epitem` 在链表里至多出现一次。这个幂等性质非常重要，想象一条连接在 10 毫秒内到达了 20 个报文，回调会被触发 20 次，但就绪链表上只会有它一个节点，等待者拿到的是「这条连接有事」的一次汇总，而不是 20 条重复通知。

`epitem` 除了挂红黑树，还通过 `fllink` 挂进 `struct file` 的 `f_ep` 链表，这条反向链表专门服务于关闭语义：当文件的最后一个引用被释放时，`__fput()` 会调用 `eventpoll_release_file()`，沿着 `f_ep` 找到所有监听着这个文件的 epitem，把它们从各自的 epoll 实例上摘掉，于是应用即使忘了 `EPOLL_CTL_DEL`，也不会在文件销毁后留下悬空的监听项。

epoll 实例可以被嵌套，把一个 epoll fd 通过 `EPOLL_CTL_ADD` 加进另一个 epoll 实例，内层实例的 `eventpoll_fops` 实现了 `.poll` 回调，会把内层就绪链表的状态报告给外层的 `poll_wait`。内核为防止环路与过深的唤醒链，在 `epoll_ctl(ADD)` 时做 `ep_loop_check()`，限制嵌套深度不超过 `EP_MAX_NESTS` 也就是 4 层，同时检查反向唤醒路径的数量，出现环路时返回 `ELOOP`；这套限制说明嵌套 epoll 是一个为分层事件模型准备的冷门能力，不适合当作常规架构。

内核还为用户能创建的监听项总数设了一条软上限 `max_user_watches`，默认值是低端内存的约 4% 除以单个 epitem 加 eppoll_entry 的成本，计算出来通常足够几十万到上百万条连接，但大量小内存容器或磁盘镜像环境里可能提前触顶，触顶时 `epoll_ctl(ADD)` 返回 `ENOSPC`。排查大量连接建立失败时，除了 `ulimit -n` 与 `/proc/sys/fs/file-max`，也要把这个限额一起核对。

讲了结构不看观测面，你很难把这些字段和机器上的数字对上号，`/proc/PID/fdinfo/<epfd>` 直接把红黑树上的监听项打印出来，下面是一段典型的输出。

```bash
$ cat /proc/1234/fdinfo/7
pos: 0
flags: 02
mnt_id: 13
tfd:        5 events:       1d data: 0000000000000005
tfd:        9 events:       19 data: 0000000000000009
```

输出里每一行 `tfd` 对应红黑树里的一个 `epitem`，`events` 是应用登记的事件掩码再按位或上内核自动加上的 `EPOLLERR` 与 `EPOLLHUP`，所以 `1d` 就是 `EPOLLIN`、`EPOLLOUT`、`EPOLLERR`、`EPOLLHUP` 的组合，`19` 则是 `EPOLLIN` 加上两个隐含位；`data` 是应用在 `epoll_event` 里塞进去的 64 位联合体，通常存 fd 或对象指针，内核只负责原样带回，不解释它的含义。

一个 `eventpoll` 实例的释放路径同样值得知道，`eventpoll_release()` 会调用 `ep_free()` 遍历红黑树，对每个 epitem 通过 `ep_remove_wait_queue()` 把 `eppoll_entry` 从目标文件等待队列里摘掉，再把 epitem 与 eppoll_entry 交还给 slab 缓存。正因为摘除动作要遍历整棵树并触碰每条连接，关闭一个挂着十万监听的 epfd 并不是一个零成本的操作，高并发服务里频繁重建 epoll 实例要留意这条清理路径的开销。

`epitem` 与 `eppoll_entry` 的释放使用了 RCU，原因在于 `ep_poll_callback` 可能在另一个 CPU 的软中断上下文里正持有 `epitem` 的指针，直接 `kfree()` 会让回调踩到已释放内存，于是释放方先把它从链表与红黑树摘掉，再通过 `call_rcu()` 延迟回收。`epitem` 里的 `rb_node` 与 `rcu_head` 共享同一块联合体内存，就是因为节点一旦离开红黑树，就不再需要树指针，正好可以把这段空间复用为 RCU 回调节点。

到这里，我们知道了 epoll 实例里有哪些结构，也知道了谁在等待队列里装着哨兵；但事件究竟怎样从一次网卡中断变成就绪链表上的一次挂链，还需要把 `epoll_ctl()` 的安装过程与 `ep_poll_callback()` 的执行过程接起来看，下一章我们就沿着这条路径走一遍。

## epoll_ctl 与 ep_poll_callback：一条事件如何走到就绪链表

`epoll_ctl()` 的系统调用入口是 `SYSCALL_DEFINE4(epoll_ctl, ...)`，它在内核里经过 `do_epoll_ctl()` 完成三件事：按 `epfd` 找到 `eventpoll` 实例、按 `fd` 找到目标文件、再按 `op` 分派到插入、修改或删除。下面这段伪代码把主干保留下来，省略了 `epoll_ctl` 对 `EPOLLWAKEUP` 权限、嵌套检查与错误回滚的细节。

```c
int do_epoll_ctl(int epfd, int op, int fd, struct epoll_event *epds)
{
    struct eventpoll *ep;
    struct epitem *epi;
    struct fd f = fdget(epfd);                   /* epoll 实例本身也是 fd */
    struct fd tf = fdget(fd);                    /* 目标文件 */
    ep = f.file->private_data;

    if (op == EPOLL_CTL_ADD)
        epds->events |= EPOLLERR | EPOLLHUP;     /* 错误与挂断总是被监听 */

    epi = ep_find(ep, tf.file, fd);              /* 在红黑树里按 (file, fd) 查找 */
    switch (op) {
    case EPOLL_CTL_ADD:
        if (!epi) return ep_insert(ep, epds, tf.file, fd, full_check);
        return -EEXIST;
    case EPOLL_CTL_MOD:
        if (!epi) return -ENOENT;
        return ep_modify(ep, epi, epds);
    case EPOLL_CTL_DEL:
        if (!epi) return -ENOENT;
        return ep_remove(ep, epi);
    }
}
```

这段代码把 `epoll_ctl` 的三个操作语义交代得很清楚：`ADD` 要求目标 `(file, fd)` 尚不存在，否则返回 `EEXIST`；`MOD` 与 `DEL` 要求它已经存在，否则返回 `ENOENT`；目标 fd 必须实现 `poll` 语义，否则 `file_can_poll()` 失败返回 `EPERM`。另外，内核在 `ADD` 与 `MOD` 时会自动把 `EPOLLERR` 与 `EPOLLHUP` 或进事件掩码，这解释了为什么应用即使只登记了 `EPOLLIN`，连接被对端重置或关闭时仍会收到挂断通知。

`ADD` 的实现在 `ep_insert()` 里，它要完成三站工作：把 epitem 插入红黑树、把哨兵挂进目标文件的等待队列、再检查目标文件当前是否已经就绪。下面是对 6.6 版本 `ep_insert()` 的简化，保留了这三站的顺序。

```c
static int ep_insert(struct eventpoll *ep, const struct epoll_event *event,
                     struct file *tfile, int fd, int full_check)
{
    struct epitem *epi = kmem_cache_zalloc(epi_cache, GFP_KERNEL);
    struct ep_pqueue epq;
    __poll_t revents;

    epi->ep = ep;
    ep_set_ffd(&epi->ffd, tfile, fd);           /* 记录 file 指针与 fd */
    epi->event = *event;                        /* 保存事件掩码与 data */
    attach_epitem(tfile, epi);                  /* 挂进 file->f_ep 反向链表 */
    ep_rbtree_insert(ep, epi);                  /* 第一站：插入红黑树 */

    epq.epi = epi;
    init_poll_funcptr(&epq.pt, ep_ptable_queue_proc);
    revents = ep_item_poll(epi, &epq.pt, 1);    /* 第二站：挂哨兵并取当前状态 */

    if (revents) {                              /* 第三站：注册时就绪，直接入链 */
        spin_lock_irq(&ep->lock);
        if (!ep_is_linked(epi))
            list_add_tail(&epi->rdllink, &ep->rdllist);
        if (waitqueue_active(&ep->wq))
            wake_up(&ep->wq);
        spin_unlock_irq(&ep->lock);
    }
    return 0;
}
```

第一站和第二站的顺序有讲究，epitem 必须先出现在 `file->f_ep` 与红黑树里，才能让后续可能发生的回调找到它；`ep_item_poll()` 调用 `vfs_poll()`，对 socket 最终走到 `sock_poll()` 再走到 `tcp_poll()`，后者检查接收队列、发送空间、错误码与关闭状态并返回当前事件掩码。与此同时，`vfs_poll()` 会把 `poll_table` 传给驱动，驱动在返回前调用 `poll_wait()`，而 `epoll` 注册的 `poll_table` 回调 `ep_ptable_queue_proc` 正是在这一刻被调用，把 `eppoll_entry` 挂进目标文件的等待队列。

**注册时先检查当前状态，是 epoll 避免 lost wakeup 的关键。** 假设内核只安装了等待队列回调，却不检查目标文件当前是否已经就绪，那么一个在 `epoll_ctl(ADD)` 之前就已经到达的数据包就不会再触发任何「边沿」，因为它的边沿已经发生在登记之前，应用将永远等不到这个事件；先挂哨兵再取当前状态，或者更准确地说在同一轮 `poll` 里既注册等待项又取得当前状态，让「注册前已就绪」与「注册后到达」两种情况都有明确的落点，前者由 `INSERT` 路径手动挂链，后者由回调路径挂链。

安装哨兵的具体工作由 `ep_ptable_queue_proc()` 完成，它是 `poll_table` 里的函数指针，目标文件每次调用 `poll_wait()` 都会走到它。

```c
static void ep_ptable_queue_proc(struct file *file, wait_queue_head_t *whead,
                                 poll_table *pt)
{
    struct ep_pqueue *epq = container_of(pt, struct ep_pqueue, pt);
    struct epitem *epi = epq->epi;
    struct eppoll_entry *pwq;

    pwq = kmem_cache_alloc(pwq_cache, GFP_KERNEL);
    init_waitqueue_func_entry(&pwq->wait, ep_poll_callback);
    pwq->whead = whead;
    pwq->base = epi;
    if (epi->event.events & EPOLLEXCLUSIVE)
        pwq->wait.flags |= WQ_FLAG_POLL_EXCLUSIVE;
    add_wait_queue(whead, &pwq->wait);
    pwq->next = epi->pwqlist;
    epi->pwqlist = pwq;
}
```

这段代码里最关键的一行是 `init_waitqueue_func_entry(&pwq->wait, ep_poll_callback)`，它把等待项的唤醒函数设成了 epoll 的回调，而不是默认的「唤醒一个睡眠进程」。从这一刻起，epoll 就混进了目标文件的等待队列，协议栈的 `sk_data_ready()` 在唤醒等待者时遍历到 `pwq->wait`，调用的就是 `ep_poll_callback()`，而不是去唤醒某个 `epoll_wait()` 调用者。

对 TCP socket 来说，目标文件的等待队列就是 `struct sock` 上的 `sk_wq`，它包含 socket 层的 `wait` 队列头，`sk_data_ready()` 默认指向的 `sock_def_readable()` 会在接收队列非空时调用 `wake_up_interruptible_sync_poll()`。关于 `sk_data_ready` 与发送侧 `sk_write_space` 如何被协议栈调用，我在 [[Linux/网络协议栈与套接字/03 Socket 内核深度解析——struct sock、接收缓冲区与发送缓冲区|Socket 内核深度解析]] 那一篇里已经详细讲过，这里只需要记住：socket 的等待队列是 epoll 与阻塞 recv 共享的同一个原语。

`MOD` 走的路径是 `ep_modify()`，它允许应用修改事件掩码与 `data`，同时会重新检查目标文件的当前状态，如果修改之后文件已经就绪且 epitem 还不在就绪链表上，就立刻把它挂上去。这个「修改后重查」的语义对 `EPOLLONESHOT` 尤其重要，因为一次事件报告之后 epitem 的用户事件位被清零，应用必须通过 `MOD` 重新武装，而重新武装的瞬间如果数据已经在缓冲区里，内核会立刻再报告一次，不会让连接卡住。

`DEL` 走的路径是 `ep_remove()`，它要按顺序做三件事：通过 `ep_remove_wait_queue()` 把该 epitem 的所有 `eppoll_entry` 从各自目标文件的等待队列上摘掉，把 epitem 从 `file->f_ep` 与红黑树里删除，最后通过 RCU 延迟释放内存。摘除等待项时必须用 `remove_wait_queue()` 并在队列锁下完成，因为同一时刻另一个 CPU 的软中断可能正在遍历这条等待队列准备调用回调。

真正把事件送进就绪链表的是 `ep_poll_callback()`。当网卡中断触发 NAPI 轮询、TCP 把数据放进接收队列后，`sk_data_ready()` 会唤醒 `sk_wq` 上的等待者，`__wake_up_common()` 遍历等待队列并调用每个等待项的 `func`，走到 epoll 的哨兵时便进入 `ep_poll_callback()`，下面是对 6.6 版本的简化。

```c
static int ep_poll_callback(wait_queue_entry_t *wait, unsigned mode, int sync, void *key)
{
    struct epitem *epi = ep_item_from_wait(wait);
    struct eventpoll *ep = epi->ep;
    __poll_t pollflags = key_to_poll(key);
    unsigned long flags;

    read_lock_irqsave(&ep->lock, flags);

    if (!(epi->event.events & ~EP_PRIVATE_BITS))
        goto out_unlock;                        /* 事件位被 ONESHOT 清零，暂不处理 */
    if (pollflags && !(pollflags & epi->event.events))
        goto out_unlock;                        /* 订阅过滤：不关心的事件直接丢弃 */

    if (READ_ONCE(ep->ovflist) != EP_UNACTIVE_PTR) {
        chain_epi_lockless(epi);                /* 正在扫链表，暂存到溢出链表 */
    } else if (!ep_is_linked(epi)) {
        list_add_tail_lockless(&epi->rdllink, &ep->rdllist);
    }

    if (waitqueue_active(&ep->wq))
        wake_up(&ep->wq);                       /* 唤醒等待结果的 epoll_wait */

out_unlock:
    read_unlock_irqrestore(&ep->lock, flags);
    return 1;
}
```

**订阅过滤、幂等挂链与唤醒收敛，是 `ep_poll_callback()` 高效运转的三条纪律。** 第一条是订阅过滤，目标文件报告的事件如果不在 epitem 的 `event.events` 里，回调立刻返回，不为没被关心的可写事件做任何后续工作；第二条是幂等挂链，`ep_is_linked()` 保证已经在就绪链表上的 epitem 不会因为连续到达的事件被重复插入；第三条是唤醒收敛，只有 `ep->wq` 上确实有睡眠者时才调用 `wake_up()`，没有等待者就只留下链表上的就绪项。

把这三条纪律放在事件风暴的画像里算一笔账，假设一万条连接在 10 毫秒内各到达 20 个报文，订阅过滤让只关心可读的应用不为可写与带外事件付出挂链成本，幂等挂链让就绪链表上至多出现一万个 epitem 而不是二十万个重复项，唤醒收敛让睡在 `epoll_wait()` 上的等待者最多被唤醒一次而不是两万次。事件数量很大，但内核侧真正要传递的「谁就绪了」这条信息被压扁成了一份，应用一次收割就能拿到全部。

回调运行在软中断上下文里，不能睡眠，也不能做耗时操作，所以 `ep_poll_callback()` 只做位运算、链表操作与唤醒，真正可能要占用时间的 `wake_up()` 以及嵌套 epoll 的 `ep_poll_safewake()` 都放在锁外或者专门的唤醒路径里。你还能看到一个叫 `key_to_poll(key)` 的转换，因为等待队列的唤醒者可能顺带传入事件掩码，但并非所有唤醒路径都会传非空的 `key`，所以回调还要在 `pollflags` 为空或与事件掩码不匹配时做保底判断。

并发下最棘手的问题出现在「一边把就绪链表拷给用户态、一边又有回调往链表里加节点」的场景，`ep_send_events()` 在扫描就绪链表期间会短暂释放 `ep->lock` 去执行 `copy_to_user()`，此时新到的回调不能直接改正在被遍历的链表，于是 `ep->ovflist` 被启用，新到的 epitem 先挂进这条单链溢出链表，扫描结束后再并回 `rdllist`。这个设计把锁的粒度控制在了链表操作上，`copy_to_user()` 这种可能触发缺页的操作不需要持锁，多核下的可扩展性因此得以保持。

另一组并发问题是 `DEL`、关闭文件与回调之间的竞态，`ep_remove()` 摘除等待项时会与正在执行的 `ep_poll_callback()` 同步，回调也可能持锁期间被 `remove_wait_queue()` 等待，文件释放路径还会通过 `POLLFREE` 这个特殊的唤醒标志通知等待项「宿主即将消失」，让回调自己把自己从队列里摘掉。`ep->mtx` 串行化 `ctl` 与事件收割，`ep->lock` 保护就绪链表与溢出链表，两把锁的分工是这套结构能在多核高频事件下稳定运行的前提。

把一次数据到达的完整链条画成时序图，从网卡到用户态的每一棒交接都很清楚。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant NIC as 网卡与 DMA
    participant SI as NAPI 与软中断
    participant TCP as TCP 层
    participant SQ as socket 等待队列 sk_wq
    participant EP as eventpoll
    participant APP as epoll_wait 调用者
    NIC->>SI: 帧写入接收环并触发中断
    SI->>TCP: 协议栈上行，数据进入 sk_receive_queue
    TCP->>SQ: sk_data_ready() -> sock_def_readable()
    SQ->>EP: 遍历等待项，调用 ep_poll_callback()
    EP->>EP: 订阅过滤、幂等挂链到 rdllist
    EP->>APP: wake_up(&ep->wq) 唤醒等待者
    APP->>EP: epoll_wait() 收割 rdllist 并拷出
    APP->>APP: read() 读取数据，可能循环到 EAGAIN
```

如上图所示，协议栈始终不知道自己正在为 epoll 服务，它只是像平时一样调用 `sk_data_ready()`，把唤醒分发给等待队列上的每一个等待项，epoll 的哨兵与阻塞 `recv()` 的睡眠者并排坐在队列里等待同一次唤醒。这种寄生式的挂接让 epoll 不需要对 TCP/IP 协议栈做任何侵入式改造，也让协议栈里的其他等待者可以继续工作。

这也是为什么 epoll 能统一监听 socket、pipe、eventfd 等各类对象，只要对象实现了 `poll` 语义并在状态变化时唤醒自己的等待队列，epoll 就能通过 `poll_wait()` 把哨兵装进去。反过来，如果一个对象没有等待队列，或者它的 `poll` 总是返回就绪，那么 epoll 要么无法监听它，要么会被它拖进忙循环，这就是前面说普通文件不适合放进 epoll 的根本原因。

把系统调用与回调路径放在一起用 `strace` 观察，你会看到 epoll 在用户态的轮廓。

```bash
$ strace -e trace=epoll_ctl,epoll_wait,accept4,read -p 1234
epoll_wait(7, [{EPOLLIN, {u32=9, u64=9}}], 1024, 1000) = 1
accept4(5, {sa_family=AF_INET, sin_port=htons(51234)}, [16], SOCK_NONBLOCK|SOCK_CLOEXEC) = 9
epoll_ctl(7, EPOLL_CTL_ADD, 9, {EPOLLIN|EPOLLET, {u32=9, u64=9}}) = 0
read(9, "GET /health HTTP/1.1\r\n", 4096) = 24
epoll_wait(7, [{EPOLLIN, {u32=9, u64=9}}], 1024, 1000) = 1
```

这段输出里 `epoll_wait` 返回的 `1` 是本次收割到的就绪事件数，花括号里的 `EPOLLIN` 是事件掩码，`u64=9` 是应用在 `data.u64` 里存的 fd；`accept4` 创建新连接后紧接着一次 `EPOLL_CTL_ADD`，说明监听 fd 与连接 fd 是分别登记的，而每次 `read()` 之后的再次 `epoll_wait` 则是下一轮事件循环的开始。用 `strace -c` 统计一段时间内的调用次数，`epoll_wait`、`read`、`write` 的占比能直接反映事件循环是在高效等待还是空转。

到这里，注册与通知的链路已经打通，剩下的是 `epoll_wait()` 怎样把就绪链表变成用户态数组，以及 LT 与 ET 在什么位置分岔，下一章我们就进入收割环节。

## epoll_wait 与 LT/ET：收割、回炉与那一条纪律

`epoll_wait()` 的主干是 `ep_poll()`，它在 `ep->mtx` 之外先检查就绪链表，有事件就调用 `ep_send_events()` 把事件拷给用户态，没有事件就把当前任务挂到 `ep->wq` 上睡眠，醒来后再检查一次就绪链表。下面这段是对 6.6 版本 `ep_poll()` 的简化，保留了等待队列与最终检查的顺序。

```c
static int ep_poll(struct eventpoll *ep, struct epoll_event __user *events,
                   int maxevents, struct timespec64 *timeout)
{
    wait_queue_entry_t wait;
    int res, eavail = ep_events_available(ep);

    while (1) {
        if (eavail) {
            res = ep_send_events(ep, events, maxevents);
            if (res)
                return res;
        }
        if (timed_out)
            return 0;
        if (signal_pending(current))
            return -EINTR;

        init_wait(&wait);                        /* 初始化等待项，唤醒时自动摘除 */
        wait.func = ep_autoremove_wake_function;
        write_lock_irq(&ep->lock);
        set_current_state(TASK_INTERRUPTIBLE);
        eavail = ep_events_available(ep);        /* 持锁做最终检查，防止丢唤醒 */
        if (!eavail)
            __add_wait_queue_exclusive(&ep->wq, &wait);
        write_unlock_irq(&ep->lock);

        if (!eavail)
            schedule_hrtimeout_range(...);       /* 睡到超时或被回调唤醒 */
        set_current_state(TASK_RUNNING);
        __remove_wait_queue(&ep->wq, &wait);
    }
}
```

这段代码最值得看的是持锁后的「最终检查」和 `__add_wait_queue_exclusive()`，前者保证即使回调刚好在「检查链表为空」与「挂入等待队列」之间的窗口里发生，睡眠者也不会错过唤醒，后者让多个线程同时调用 `epoll_wait()` 时唤醒只投递给其中一个，避免所有等待者被同一批事件一起叫醒。等待项采用 `ep_autoremove_wake_function`，被唤醒时它会自动从 `ep->wq` 上摘掉自己，正常路径下不再需要额外获取 `ep->lock` 去删除节点。

真正的收割在 `ep_send_events()` 里，它把 `ep->rdllist` 上的节点转移到局部链表，逐个调用 `ep_item_poll()` 二次确认当前状态，确认有事件就把它组装成 `epoll_event` 拷给用户态，然后按触发模式决定是否把它放回就绪链表。下面是对 6.6 版本核心循环的简化。

```c
static int ep_send_events(struct eventpoll *ep,
                          struct epoll_event __user *events, int maxevents)
{
    LIST_HEAD(txlist);
    struct epitem *epi, *tmp;
    int res = 0;

    mutex_lock(&ep->mtx);
    ep_start_scan(ep, &txlist);                 /* 把 rdllist 转到局部 txlist */
    list_for_each_entry_safe(epi, tmp, &txlist, rdllink) {
        __poll_t revents;
        if (res >= maxevents)
            break;
        list_del_init(&epi->rdllink);
        revents = ep_item_poll(epi, &pt, 1);    /* 再次调用 poll 确认当前状态 */
        if (!revents)
            continue;                           /* 事件已被别的线程取走 */
        if (!epoll_put_uevent(revents, epi->event.data, events)) {
            list_add(&epi->rdllink, &txlist);   /* 拷贝失败，放回去 */
            res = res ?: -EFAULT;
            break;
        }
        res++;
        if (epi->event.events & EPOLLONESHOT)
            epi->event.events &= EP_PRIVATE_BITS;   /* 失活，等待 MOD 重新武装 */
        else if (!(epi->event.events & EPOLLET))
            list_add_tail(&epi->rdllink, &ep->rdllist); /* LT 回炉 */
    }
    ep_done_scan(ep, &txlist);
    mutex_unlock(&ep->mtx);
    return res;
}
```

这段循环里藏着收割环节的全部关键语义：进入时 `rdllist` 被整体挪到局部 `txlist`，新到的回调会暂时落到 `ovflist` 上，避免打乱正在遍历的链表；对每个 epitem 先 `list_del_init()` 从链表摘掉，再调用 `ep_item_poll()` 重新确认一次，这是因为就绪链表上的记录是「过去某一刻发生的事件」，等到收割时数据可能已经被另一个线程读走，二次确认可以避免把虚假的可读事件交给应用。

二次确认之后的分岔就是 LT 与 ET 的全部差异：如果 epitem 没有 `EPOLLET`，也就是默认的 LT（Level Triggered，水平触发），内核会在拷贝事件之后把 epitem 重新挂回 `ep->rdllist`，下一轮 `epoll_wait()` 还会再次报告它，只要接收缓冲区里还有数据、发送缓冲区里还有空间，通知就会持续存在；如果 epitem 带了 `EPOLLET`（Edge Triggered，边缘触发），内核不会把它放回去，除非协议栈下一次状态变化再触发 `ep_poll_callback()`，否则即便缓冲区里还剩数据，epoll 也不再报告。

这个分岔可以用一张图看清楚，顺便把 `EPOLLONESHOT` 的位置也标出来。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    EV["事件到达：ep_poll_callback 挂链"] --> WAIT["epoll_wait 收割"]
    WAIT --> CHECK{"ep_item_poll 二次确认<br/>此刻仍然就绪？"}
    CHECK -->|"否"| DONE["丢弃陈旧条目"]
    CHECK -->|"是"| COPY["拷贝 epoll_event 到用户态"]
    COPY --> ONESHOT{"带 EPOLLONESHOT？"}
    ONESHOT -->|"是"| OFF["清零用户事件位<br/>等待 EPOLL_CTL_MOD 重新武装"]
    ONESHOT -->|"否"| ET{"带 EPOLLET？"}
    ET -->|"是"| LEAVE["不出回就绪链表<br/>等待下一次边沿"]
    ET -->|"否，LT"| RELINK["重新挂回 rdllist<br/>下一轮继续报告"]

    classDef start fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef branch fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef done fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class EV,WAIT,COPY start
    class CHECK,ONESHOT,ET branch
    class DONE,OFF,LEAVE,RELINK done
```

如上图所示，LT 与 ET 的差异发生在「收割后是否回炉」这一步，而 `EPOLLONESHOT` 是在回炉之前先按下的总开关，它让 epitem 在报告一次之后彻底失活，不管当前是 LT 还是 ET。图中三条分支对应三种通知语义，**LT 订阅的是状态，ET 订阅的是边沿，ONESHOT 管理的是「同一次通知可以交给几个处理者」**，三者并不冲突，可以按位组合。

把 LT 与 ET 放回硬件中断的原语境会更容易理解，电平触发以「引脚处于高电平」为条件，只要电平还在就持续触发，边沿触发以「电平从低跳到高」的瞬间为条件，跳变一次只通知一次。内核借用了这对术语，默认用 LT，因为它对应用最宽容，状态还在就持续提醒；ET 需要应用显式加 `EPOLLET` 开启，因为它把「不能漏掉通知」的责任转移给了应用。

ET 的纪律可以压成一句代码规范：收到可读事件后循环 `read()` 直到返回 `EAGAIN`，收到可写事件后循环 `write()` 直到返回 `EAGAIN`，并且 fd 必须设置成非阻塞。下面这段读循环是 ET 模式的标准骨架，省略了错误处理与业务解析，只保留「抽干」这一件事。

```c
/* ET 模式：非阻塞 fd，循环读到 EAGAIN */
for (;;) {
    ssize_t n = read(fd, buf, sizeof(buf));
    if (n > 0) {
        consume(buf, n);
        continue;
    }
    if (n == 0) {                       /* 对端关闭，EOF */
        close_conn(fd);
        break;
    }
    if (errno == EAGAIN || errno == EWOULDBLOCK)
        break;                          /* 缓冲区抽干，等待下一个边沿 */
    if (errno == EINTR)
        continue;                       /* 被信号打断，重试 */
    close_conn(fd);                     /* 其他错误，关闭连接 */
    break;
}
```

**ET 的纪律只有一句话：非阻塞 fd、循环读写到 EAGAIN、EPOLLOUT 按需注册用完即拆。** 前两条已经在代码里体现，第三条容易被忽略；**ET 与阻塞 fd 的组合会让事件循环线程睡死在 `read()` 上**，循环到缓冲区抽干后再读一次，阻塞 fd 就会让人睡在 `read()` 里，所以「ET 必须配非阻塞」不是风格建议，而是逻辑上的必然。

监听 fd 在 ET 模式下同样要抽干，`accept()` 只取一个连接就返回，剩下的连接可能已经躺在全连接队列里却等不到下一次边沿，因此标准写法是循环调用 `accept4()` 直到返回 `EAGAIN`。下面这段代码展示了监听 fd 的抽干循环，`accept4()` 直接给新连接带上 `SOCK_NONBLOCK` 与 `SOCK_CLOEXEC`，省掉后续两次 `fcntl()`。

```c
for (;;) {
    int cfd = accept4(lfd, NULL, NULL, SOCK_NONBLOCK | SOCK_CLOEXEC);
    if (cfd < 0) {
        if (errno == EAGAIN || errno == EWOULDBLOCK)
            break;                      /* 全连接队列已空 */
        if (errno == EINTR)
            continue;
        break;
    }
    struct epoll_event ce = {
        .events = EPOLLIN | EPOLLET | EPOLLRDHUP,
        .data.fd = cfd,
    };
    epoll_ctl(epfd, EPOLL_CTL_ADD, cfd, &ce);
}
```

这里顺便带出 `EPOLLRDHUP` 的用途，它表示对端关闭了写方向或者关闭了连接，应用可以在 `events` 里显式登记它，从而在读取返回 0 之前就感知到半关闭状态。对代理、网关这类需要区分「读完了请求但还可以回写」的服务来说，`EPOLLRDHUP` 比等到 `read()` 返回 0 更早一步，也能避免把正常的半关闭误当成错误。

ET 模式下的写事件是另一个高频坑，`EPOLLOUT` 的边沿发生在「发送缓冲区从满变为不满」的瞬间，如果连接建立后立刻登记 `EPOLLOUT`，内核看到此刻可写会立刻报告一次，之后缓冲区一直不满，就再也不会有新的边沿；正确的做法是先在写路径上直接 `write()`，只有返回 `EAGAIN` 才通过 `EPOLL_CTL_MOD` 把 `EPOLLOUT` 加上，写完后再把它摘掉。

```c
ssize_t n = write(fd, buf, len);
if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
    ev.events = EPOLLIN | EPOLLOUT | EPOLLET;    /* 只有写不进去才关注可写 */
    epoll_ctl(epfd, EPOLL_CTL_MOD, fd, &ev);
}
/* 在 EPOLLOUT 回调里继续写，写空后把 EPOLLOUT 从掩码里去掉 */
```

忘记摘掉 `EPOLLOUT` 的后果是事件循环空转，每一轮 `epoll_wait()` 都会立刻返回可写，但应用其实没有数据要发，CPU 被烧在无意义的系统调用与回调上；如果事件循环恰好在多线程下共享 epfd，多个线程还会被同一个可写事件反复唤醒，问题更难排查。这也是为什么很多框架对连接写缓冲区采用「配额 + 按需注册」的组合，而不是把 `EPOLLOUT` 常驻。

除了 `EPOLLIN` 与 `EPOLLOUT`，`epoll` 还有几个常用事件位：`EPOLLPRI` 表示带外数据到达，`EPOLLRDHUP` 表示对端半关闭，`EPOLLERR` 与 `EPOLLHUP` 表示文件出错或挂断且无需显式登记，`EPOLLWAKEUP` 用于在特定场景下阻止系统挂起。`EPOLLWAKEUP` 需要 `CAP_BLOCK_SUSPEND` 权限，在普通服务里很少出现，遇到权限相关错误时可以先检查这个标志而不是怀疑 epoll 本身。

回到收割的成本账，`epoll_wait()` 每次返回至多 `maxevents` 个事件，如果就绪项多于 `maxevents`，没有被拷走的部分会被并回就绪链表，留到下一次调用再确认，因此**调大或调小 `maxevents` 不会丢事件，只会影响单次系统调用的往返次数与单轮处理时长**。Redis 与 Nginx 这类框架通常把 `maxevents` 取在 1024 左右，同时给每轮事件循环设一个软预算，避免某一轮处理过多连接导致其他连接饥饿。

把 LT 与 ET 的主要差异收进一张表，选型时可以对照自己的代码能力与流量形态。

| 维度 | LT（默认） | ET（EPOLLET） |
| :--- | :--- | :--- |
| 通知语义 | 状态仍在就绪就持续报告 | 只在状态变化时报告一次 |
| fd 要求 | 阻塞或非阻塞都可以 | 必须非阻塞 |
| 读写方式 | 允许部分读取，下一轮继续 | 必须循环读写到 EAGAIN |
| EPOLLOUT | 可以常驻，但需注意空转 | 按需注册，写完即拆 |
| 容错性 | 应用写错也容易自愈 | 漏一次通知就可能挂住连接 |
| 典型使用者 | Redis 与多数通用框架 | Nginx 连接 fd、Netty 原生传输 |

这张表里最容易忽略的是 EPOLLOUT 那一行，它与读写本身无关，却是 ET 服务器 CPU 空转的头号来源；而容错性那一行解释了一个常被争论的问题：ET 相对 LT 的吞吐收益在多数基准里并没有数量级的差距，真正决定性能的往往是连接数、缓冲区、拷贝方式与系统调用批量化，ET 省掉的只是「同一条连接被重复报告」的部分开销。

既然如此，为什么 Linux 的默认值仍然是 LT，答案在于默认值是对使用者分布的判断，多数业务代码需要的是可再生的、写错了也能自愈的通知语义，ET 留给那些愿意为性能签署严格纪律、并且能用框架把纪律封装起来的少数人。Nginx 在连接 fd 上用 ET，但它在读路径里会用 `ioctl(FIONREAD)` 探测缓冲区剩余字节，确认没有剩余才清空 `ready` 标记，用一次便宜的探测代替无脑循环读，这套做法我在 [[中间件/Nginx/01 事件驱动模型：epoll 与 Master-Worker 进程架构|Nginx 的事件驱动模型]] 那一篇里展开过，值得对照阅读。

`EPOLLONESHOT` 是第三种语义，它让 epitem 在报告一次之后自动失活，直到应用用 `EPOLL_CTL_MOD` 重新武装；注意内核在收割时执行的是 `epi->event.events &= EP_PRIVATE_BITS`，也就是把用户登记的事件位清零，只保留内部标志位。**EPOLLONESHOT 把一次通知变成令牌，谁拿到谁独占处理权。** 在多线程共享同一个 epfd 的模型里，如果没有它，线程 A 拿到事件后还在处理，线程 B 可能因为下一次回调再次拿到同一条连接的事件，两个线程并发读写同一条连接，只有在处理完、重新武装之后，其他线程才有机会拿到下一次通知。

```c
/* 处理完事件后重新武装 ONESHOT */
ev.events = EPOLLIN | EPOLLET | EPOLLONESHOT;
ev.data.fd = fd;
epoll_ctl(epfd, EPOLL_CTL_MOD, fd, &ev);
```

这段 MOD 调用就是 `EPOLLONESHOT` 的代价，每个事件都要多一次系统调用，在高频小事件场景下这笔开销需要认真估算；它也带来一个好处：如果把重新武装的动作放在业务处理完成之后，就等于用一次系统调用换来了「同一连接的事件串行处理」的保证，省掉了应用层为每条连接维护锁的麻烦。

多线程共享 epfd 还有一个不需要 `EPOLLONESHOT` 的场景，那就是多个线程各自调用 `epoll_wait()`，但每条连接只由固定的一个线程处理，此时内核的收割语义保证同一批就绪项不会被两个线程重复取走，因为 `ep_send_events()` 会在 `ep->mtx` 下把节点从就绪链表摘掉并把它们拷给自己。不过收割与处理之间没有原子性，线程 A 拿到 fd X 的事件后还没处理完，fd X 的新事件已经再次入链并被线程 B 收走，这种「同一连接、两次事件、两个线程」的并发仍然可能发生，是否接受它取决于应用层的读写模型。

`epoll_wait()` 的超时参数与信号处理也值得说清楚，超时单位为毫秒，传 0 表示非阻塞检查，传 -1 表示无限等待，返回 -1 且 `errno == EINTR` 表示被信号打断，循环里应当重新计算剩余超时而不是直接重试 -1；`epoll_pwait()` 允许在等待时临时屏蔽信号集，`epoll_pwait2()` 用 `struct timespec` 提供纳秒精度，这些接口对需要与信号、定时器精密协作的运行时很重要。

讲到这里，收割环节的路径已经完整，我们知道事件怎样被重复报告、怎样按需失活，也知道 ET 的纪律为什么不能打折；但还有一类问题会在长时间运行的服务里浮现，比如关闭 fd 之后 epoll 为什么还在报告它、多个进程监听同一个端口为什么会一起被唤醒、多线程共享 epoll 与每线程独立 epoll 该怎么选，下一章我们把这些生命周期与惊群问题收束起来。

## 惊群、fd 生命周期与工业落地：epoll 的边界与纪律

先看 fd 生命周期里最容易被误解的一条，**epoll 监听的是打开文件描述，而不是文件描述符这个整数。** 当应用调用 `epoll_ctl(ADD, fd)` 时，内核在 epitem 里记录的是 `struct file *` 与 fd 整数，但真正让事件成立的是文件对象及其等待队列；如果同一文件被 `dup()`、`fork()` 或 `SCM_RIGHTS` 复制出多个描述符，这些描述符共享同一个文件对象，关闭其中一个并不会销毁文件，也不会让 epitem 从 epoll 里消失。

**关闭一个 fd 不会立刻摘掉 epitem，只有最后一个打开文件描述被释放才会触发清理。** 只有当指向该文件的最后一个文件描述符被关闭、文件对象的引用计数归零、`__fput()` 真正执行时，`eventpoll_release_file()` 才会沿着 `file->f_ep` 把监听着它的 epitem 全部摘掉。这个语义解释了一个经典现象：服务进程 `close(fd)` 之后，epoll 依旧在报告这个连接的事件，因为某个地方的 `dup()` 副本或者 `fork()` 出来的子进程还持有这个文件，正确的做法是在关闭前显式调用 `EPOLL_CTL_DEL`，并检查是否有未关闭的复制描述符。

这个语义还带来一个更隐蔽的坑，epoll 的 `data` 字段是应用自己存的，内核完全不解释，如果应用在 `data.fd` 里存了 fd 整数，而连接关闭后这个整数被新连接复用，你会收到带着新 fd 编号的旧事件，或者拿着已经指向别的文件的 fd 去读数据；稳健的框架会在 `data.ptr` 里存一个带引用计数的连接对象指针，在事件到达时先校验对象状态，而不是假设 fd 与连接的映射永远不会变。

epfd 自身的生命周期同样由文件引用计数管理，`fork()` 之后子进程继承 epfd，父子进程指向同一个 `eventpoll` 实例，会在同一个就绪链表上竞争收割；如果子进程随后 `exec()`，没有设置 `EPOLL_CLOEXEC` 的 epfd 会被继承到新程序里，造成监听关系泄漏。所以创建时始终带上 `EPOLL_CLOEXEC`，`fork()` 之后在子进程里主动关闭不需要的 epfd，是底层服务的基本纪律。

讲完 fd，再看惊群（thundering herd），它指的是多个进程或线程等待同一个事件，事件到达时它们全部被唤醒，却只有一个能真正处理，其余的都白跑一趟。epoll 时代的惊群有两个战场，老战场是多个进程阻塞在同一个监听 fd 的 `accept()` 上，内核很早就用独占等待项与 `WQ_FLAG_EXCLUSIVE` 让 `accept()` 的唤醒逐一化，新连接到来时通常只唤醒一个等待者。

新战场是多个进程各自拥有 epoll 实例、却都把同一个监听 fd 加进自己的 epoll，新连接到来时监听 socket 的等待队列上挂着多个 epoll 实例的哨兵，`sk_data_ready()` 一次唤醒会把所有实例的回调都跑一遍，每个实例的就绪链表都多出一个监听 fd，随后每个进程的 `epoll_wait()` 都被唤醒，最终只有一个进程能 `accept()` 成功。Linux 4.5 引入的 `EPOLLEXCLUSIVE` 就是针对这个问题，它让 epoll 的等待项在监听 socket 的等待队列上以独占方式排队，一次唤醒只挑其中一个等待项。

**EPOLLEXCLUSIVE 压制的是多个 epoll 实例对同一个文件的唤醒放大。** 它只能在 `EPOLL_CTL_ADD` 时使用，不能通过 `MOD` 添加，也不能用在被监听的 epoll fd 上，内核在 `do_epoll_ctl()` 里会检查这些约束并返回 `EINVAL`；另外，`EPOLLEXCLUSIVE` 只影响等待队列上的唤醒选择，不改变「哪一个进程最终拿到连接」的分配策略，内核按等待队列顺序扫描，长期运行下容易偏向队列里的固定一端。

Nginx 在 1.11.3 之后把 `accept_mutex` 的默认值改成了关闭，并在多 Worker 场景下用 `EPOLLEXCLUSIVE` 注册监听 fd，同时加了 `ngx_reorder_accept_events()` 一类的重挂逻辑，周期性把监听 fd 从 epoll 里摘掉再加回去，用轮换等待队列顺序的方式缓解偏斜；更彻底的方案是 `SO_REUSEPORT`，Linux 3.9 之后多个进程可以各自绑定同一个端口，内核在握手阶段按四元组哈希把连接分给某个监听 socket，每个进程拥有独立的监听队列与独立的 epoll，从源头上取消了共享等待队列。

这两条路线各有代价，`EPOLLEXCLUSIVE` 保留单一监听队列，兼容性依赖内核版本，唤醒偏斜需要应用自己补偿；`SO_REUSEPORT` 把分发权交给内核哈希，配置简单、扩展性好，但长连接场景下如果一个 Worker 变慢，哈希不会感知它的负载，连接会继续按四元组分过去，需要配合 `SO_REUSEPORT` 的负载均衡策略或外部机制调整。`accept_mutex` 是纯用户态的互斥方案，在旧内核或需要严格控制唤醒次数的环境里仍有价值，我在 Nginx 那一篇里把三条路线的取舍展开过，这里不再重复。

多线程共享同一个 epfd 与「每线程一个 epoll 实例」是另一个维度的选择，前者让多个线程从同一个就绪链表里收割事件，内核用 `ep->mtx` 与独占等待项保证同一批事件不会被重复拷出，但唤醒哪个线程不可控，缓存行迁移与锁竞争也随线程数上升；后者让每个线程拥有独立的事件循环与独立的就绪链表，线程之间不需要共享锁，代价是连接在创建时就要决定归属，负载均衡要靠 `SO_REUSEPORT`、`accept()` 分发或者任务队列来做。

把这一章的决策点画成一张图，你会更容易看出每种标志与模式各自解决的问题。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    START["要为监听对象选择 epoll 用法"] --> Q1{"是否多个进程各自监听<br/>同一个 listen fd？"}
    Q1 -->|"是"| Q2{"内核支持且需要<br/>保留单一监听队列？"}
    Q2 -->|"是"| EX["监听 fd 用 EPOLLEXCLUSIVE<br/>必要时周期重挂缓解偏斜"]
    Q2 -->|"否"| RP["SO_REUSEPORT<br/>每进程独立监听 socket 与 epoll"]
    Q1 -->|"否"| Q3{"是否多个线程共享同一个 epfd？"}
    Q3 -->|"是"| Q4{"是否要求同一连接<br/>事件串行处理？"}
    Q4 -->|"是"| OS["EPOLLONESHOT<br/>处理完用 MOD 重新武装"]
    Q4 -->|"否"| SHARE["共享 epfd，接受<br/>同连接并发事件的可能"]
    Q3 -->|"否"| Q5{"读写路径是否<br/>需要压榨通知次数？"}
    Q5 -->|"是"| ET["EPOLLET + 非阻塞 fd<br/>循环抽干、EPOLLOUT 按需注册"]
    Q5 -->|"否"| LT["默认 LT<br/>允许部分读写，容错优先"]

    classDef q fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef a fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class START,Q1,Q2,Q3,Q4,Q5 q
    class EX,RP,OS,SHARE,ET,LT a
```

如上图所示，惊群问题在监听 fd 上用 `EPOLLEXCLUSIVE` 或 `SO_REUSEPORT` 解决，并发处理问题在连接 fd 上用 `EPOLLONESHOT` 或线程归属解决，通知次数问题用 LT/ET 的取舍解决；这三个维度彼此独立，很多框架会组合使用，比如 Nginx 用 `SO_REUSEPORT` 或 `EPOLLEXCLUSIVE` 处理监听 fd，用 ET 处理连接 fd，又用每 Worker 独立的 epoll 避免共享锁。

工业界对 epoll 的使用方式能帮你把前面的机制对应到真实代码，Nginx 的 `ngx_epoll_module.c` 里，每个 Worker 进程创建一个 epoll 实例，事件循环调用 `epoll_wait()` 并把超时设成最近一个定时器的到期时间，监听 fd 用 LT 注册并在 `ngx_event_accept()` 里循环 `accept()`，连接 fd 用 ET 注册并在读事件里按状态机处理。Nginx 的监听 fd 用 LT 是有意为之，因为只要 accept 队列里还有连接，下一轮 `epoll_wait()` 就会把监听 fd 再报上来，配合 `multi_accept` 可以把队列清空，连接 fd 用 ET 则是为了减少无谓的唤醒。

Redis 的 `ae_epoll.c` 采取了相反的取舍，它只有一个主线程，所有 fd 都用默认的 LT 注册，整个文件里找不到 `EPOLLET`，事件循环 `aeApiPoll()` 只是简单包装 `epoll_wait()`。LT 让 Redis 的读写回调可以只读一次、只写一次，没读完的数据下一轮还会被报告，代码简单、不会因为漏读而挂住连接，代价是某些活跃连接会多几次通知，但 Redis 的瓶颈通常在内存与命令执行，不在通知次数上。

Netty 的路径分成两层，Java NIO 的 `Selector` 在 Linux 上封装的是 epoll，但 JDK 的抽象把事件循环限制在 LT 的语义里；Netty 的原生 Epoll Transport 通过 JNI 直接调用 epoll 接口，暴露了 `EPOLLET` 等能力，也省掉了 JDK 对象与系统调用之间的一层封装，代价是只能在 Linux 上运行并且需要额外的原生库。Netty 的 `EventLoop` 把 epoll 的就绪事件投递给 `ChannelPipeline`，上层代码看到的是回调与 Future，而不再是 `events` 数组，这层抽象我在 [[Java/Netty/03 EventLoop与线程模型——Reactor模式的落地实现|Netty 的 EventLoop]] 里拆过。

Go 运行时的 netpoller 走的是第三条路，它在 `runtime/netpoll_epoll.go` 里创建 epoll 实例，用 `EPOLLIN | EPOLLOUT | EPOLLRDHUP | EPOLLET` 注册 fd，把 ET 的抽干纪律收进了运行时，应用写的是阻塞式的 `conn.Read()`，运行时在底层把 Goroutine 挂起并在事件到达时唤醒它。Go 的 `netpoll()` 返回的是一串已经就绪的 Goroutine，而不是 fd 列表，调度器拿到之后直接把它们放进运行队列，epoll 的 LT/ET 细节、非阻塞 fd、`EAGAIN` 处理全部对业务代码不可见，这条封装路径我在 [[Golang/Go并发编程/12 Go 网络编程——netpoller 与 Goroutine-per-Connection|Go netpoller]] 那一篇里详细展开。

四个实现放在一起可以看出一个共同规律，epoll 越靠近业务代码，暴露的语义越细、性能调优的余地越大，但应用要承担的纪律也越多；epoll 越下沉到运行时或框架里，业务代码越简单，代价是排障要穿透更多抽象层。选型时除了比较吞吐，还要问团队能否守住 ET 的纪律、能否读懂事件循环的观测数据，否则 LT 加一个清晰的架构往往比强上 ET 更稳。

观测 epoll 服务的健康度，最直接的工具是 `strace -c` 与 `perf top`，前者给出 `epoll_wait`、`epoll_ctl`、`read`、`write` 的调用次数与耗时，后者给出内核符号的热点分布。

```bash
$ strace -c -f -p 1234 -e trace=epoll_wait,epoll_ctl,read,write
% time     seconds  usecs/call     calls    errors syscall
------ ----------- ----------- --------- --------- ----------------
 61.42    0.482100          40     12048           epoll_wait
 28.10    0.220500          18     12250           read
  8.33    0.065400          53      1230           write
  2.15    0.016900          28       602           epoll_ctl
```

这段统计里 `epoll_wait` 的调用次数远多于 `epoll_ctl`，说明事件循环处于稳定等待状态，新增与注销监听项只发生在连接建立与关闭时；`read` 的次数与 `epoll_wait` 接近，符合「一次收割对应一次读取」的预期。如果反过来看到 `epoll_wait` 的返回次数很高但每次返回的事件很少，或者 `epoll_ctl` 的调用频率随吞吐线性上升，就要怀疑是不是事件循环在空转、短连接抖动过多，或者 `EPOLLOUT` 没有按需摘除。

`perf top` 里与 epoll 相关的符号也值得认识，`ep_poll`、`ep_send_events`、`ep_poll_callback`、`tcp_poll`、`sock_poll` 的出现比例反映了等待、收割与回调各自占用的 CPU；如果一个服务的 `ep_poll_callback` 占比很高，通常意味着事件非常密集或者回调路径被大量无关事件触发，需要检查订阅掩码是否包含了不需要的事件，或者连接是否处于高频可写状态把 `EPOLLOUT` 打爆。

除了工具，事件循环自身的指标也很重要，单轮 `epoll_wait()` 加上事件处理的总耗时应当明显小于事件平均到达间隔，如果单轮处理持续超时，就绪链表会越积越多，LT 模式下表现为同一条连接被反复报告、处理延迟阶梯式上升；`epoll_wait()` 的返回间隔分布出现双峰，往往意味着一部分连接在空转或者某条连接在积压，`maxevents` 设得过大、单条连接一次读太多数据，都会让单轮预算被少数连接吃掉。

把边界收一收，epoll 的优势公式是「监听数大、就绪比例低」，监听总数越大、同时活跃的连接越少，被省掉的扫描与重复提交越多；如果一千条连接条条繁忙，就绪链表每轮都接近全量，epoll 相对 poll 的节省趋近于零，此时接口易用性反而成为主要考量。短连接风暴是另一个边界，每条连接都要经历 `epoll_ctl(ADD)` 与 `epoll_ctl(DEL)` 的红黑树操作与对象分配，连接生命周期太短会让「登记一次、长期受益」的模型来不及摊销。

还有一层边界是 epoll 只解决「等」，不解决「搬」，每个就绪事件之后仍然要 `read()`/`write()`，每轮 `epoll_wait()` 本身也是一次系统调用，在高频小消息场景下系统调用往返会成为新的瓶颈；`io_uring` 把提交与完成批量化、把 socket 读写也纳入环形队列，正是为了省掉这部分固定成本，它并没有绕过协议栈，而是换了提交与收割的接口形态，这条线我在 [[Linux/网络协议栈与套接字/08 高性能网络编程——io_uring 网络、SO_REUSEPORT 与多队列 NIC|高性能网络编程]] 里接着讲。

最后还有编程模型上的边界，事件驱动把等待变便宜，却把控制流拆碎。阻塞模型里一个函数顺序完成的「读、处理、写」，在事件模型里被拆成几个互不相连的回调，中间状态必须挂在连接对象上，业务流程一旦跨越多个事件，代码的可读性与调试难度都会上升；协程与运行时封装之所以流行，正是因为它们用同步的写法拿事件驱动的性能，底层仍然是 epoll，改变的只是人类面对的控制流形态。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux epoll 的内核实现，包括 select 与 poll 的成本结构、`eventpoll` 的三件家当、`epoll_ctl()` 的注册路径、`ep_poll_callback()` 的通知路径、`epoll_wait()` 的收割与 LT/ET 分岔，以及生命周期、惊群与工业落地的边界。

回顾整条主线，我们先从 select 的三重税与 poll 的未竟之业出发，看到查询式多路复用为什么会在万级连接面前撞墙，也理解了 epoll 把「每次重新陈述」变成「登记一次、回调推送」的结构性转向；接着我们打开 `eventpoll` 实例，看清红黑树如何记住订阅关系、就绪链表如何只装就绪项、等待队列如何承载睡眠者，以及 `epitem` 与 `eppoll_entry` 如何把 epoll 自己的状态与目标文件的等待队列缝在一起。

在通知路径上，我们看到 `epoll_ctl(ADD)` 如何先查重、再挂哨兵、最后检查当前状态，理解了注册即检查对 lost wakeup 的意义，也看到 `ep_poll_callback()` 如何在软中断里用订阅过滤、幂等挂链与唤醒收敛把事件风暴压成一份就绪列表；在收割路径上，我们看到 `ep_send_events()` 如何二次确认事件、按 LT 回炉、按 ET 放行、按 `EPOLLONESHOT` 失活，也理解了 ET 的循环抽干与 `EPOLLOUT` 按需注册为什么是逻辑必然而不是风格偏好。

随后我们把视角拉到生命周期与工程落地，看清了 epoll 监听打开文件描述而非整数 fd 带来的关闭语义，理解了 `EPOLLEXCLUSIVE`、`SO_REUSEPORT` 与 `accept_mutex` 在惊群问题上的分工，也对照了 Nginx、Redis、Netty 与 Go netpoller 各自把 epoll 封装到了哪一层。**epoll 的本质，是把「谁在等什么」从每次调用的参数搬进内核，交给数据结构与回调维护。** 理解了这份状态放在哪里、由谁维护、在什么条件下失效，你再看任何一个事件驱动框架的源码，都能认出那三件家当与那条回调链。

在下一篇文章中，我会顺着「等」转向「搬」，走进 [[Linux/网络协议栈与套接字/05 零拷贝技术全景——sendfile、splice 与 DMA gather|零拷贝技术全景]]，看一看一次文件到网络的传输为什么会经历四次拷贝与四次上下文切换，以及 `sendfile`、`splice`、`mmap` 与 DMA gather 各自省掉了哪一次搬运。

## 参考资料

1. Linux man-pages, `epoll(7)`, `epoll_create(2)`, `epoll_ctl(2)`, `epoll_wait(2)`: https://man7.org/linux/man-pages/man7/epoll.7.html
2. Linux Kernel 源码, `fs/eventpoll.c`（`eventpoll`、`epitem`、`eppoll_entry`、`ep_poll_callback`、`ep_send_events`）与 `include/uapi/linux/eventpoll.h`: https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/tree/fs/eventpoll.c
3. Davide Libenzi, *epoll* 内核补丁与设计说明（Linux 2.5.44 引入）, 2002.
4. Dan Kegel, *The C10K Problem*, 1999: http://www.kegel.com/c10k.html
5. W. Richard Stevens, Bill Fenner, Andrew M. Rudoff, *UNIX Network Programming, Volume 1: The Sockets Networking API*, 3rd Edition, Addison-Wesley, 2004.
6. Nginx 源码, `src/event/modules/ngx_epoll_module.c` 与 `src/event/ngx_event_accept.c`: https://github.com/nginx/nginx
7. Redis 源码, `src/ae_epoll.c`（`aeApiPoll` 封装 `epoll_wait`）: https://github.com/redis/redis
8. Go 运行时源码, `src/runtime/netpoll_epoll.go` 与 Linux `epoll` 相关提交说明: https://github.com/golang/go/blob/master/src/runtime/netpoll_epoll.go
