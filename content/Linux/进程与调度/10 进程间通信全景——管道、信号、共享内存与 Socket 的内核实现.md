---
title: "10 进程间通信全景——管道、信号、共享内存与 Socket 的内核实现"
date: 2026-12-21
tags: [Linux, 内核, 并发编程, 网络]
keywords: [IPC, 管道, pipe_buffer, PIPE_BUF, SIGPIPE, EOF, signalfd, 共享内存, tmpfs, /dev/shm, POSIX IPC, System V IPC, 消息队列, Unix Domain Socket, SCM_RIGHTS, SO_PEERCRED, eventfd, memfd, pidfd, io_uring, splice]
aliases: [Linux IPC, 进程间通信原理, Unix Domain Socket 内核实现, 管道内核实现, 共享内存与消息队列]
---

# 10 进程间通信全景——管道、信号、共享内存与 Socket 的内核实现

**摘要：**

在上一篇文章里，我沿着调度器的演进讲完了实时调度与实时进程的取舍，看到内核如何在时间维度上切分 CPU，而进程之间除了争抢 CPU，还要交换数据与控制信号，独立虚拟地址空间和独立 fd 表让这种交换本身变成了一个需要专门机制的问题。本文把 Linux 上常见的 IPC 机制放在同一条主线上，先说明所有机制都绕不开内核对象、共享物理内存与外部介质这三种中介形态，再从 System V 与 POSIX 两套接口的演化讲起，逐项拆开管道环形缓冲区、PIPE_BUF 原子性、SIGPIPE 与 EOF、signalfd、tmpfs 共享内存、/dev/shm、消息队列边界、Unix Domain Socket 传递 fd 与凭证的内核路径，最后落到 eventfd、memfd、pidfd 与 io_uring 这批 fd 型新接口，并给出按数据量、方向和同步需求收敛选项的判据。读完之后，你应当能够回答两个问题：这些机制在内核里究竟靠什么工作，以及面对一个具体场景该把哪些责任交给内核。

## 隔离之后，进程靠什么互相说话

在上一篇文章 [[Linux/进程与调度/09 实时调度与调度策略全景——SCHED_FIFO、SCHED_RR 与 SCHED_DEADLINE|实时调度与调度策略全景]] 中，我为你详细讲解了实时调度策略如何为关键任务保留 CPU 时间，而今天我们要把视角从「谁先运行」转到「它们如何交换信息」。

前面几篇反复讲到进程隔离：每个进程有自己的 `mm_struct` 与页表、自己的文件描述符表、自己的信号处理设置，内核还通过 Namespace 把这些视图进一步切分，让不同容器里的同名资源互不相干。

这份隔离有一个直接后果，那就是一个进程里的指针在另一个进程里毫无意义，因为同一段虚拟地址在两个页表里指向的物理页往往不同，你无法靠传一个地址就把数据交给对方。

同样地，文件描述符编号也只是进程自己 fd 表里的下标，A 进程的 fd 3 可能是一个日志文件，B 进程的 fd 3 可能是一个网络连接，光把数字 3 传过去不会让对方看到任何东西。

但真实的系统里进程必须协作：shell 用 `ls | wc -l` 让两个程序首尾相接，Nginx 的 master 把连接分给 worker，浏览器把渲染任务拆进独立进程，数据库的后端进程共享同一份缓冲区，这些场景都需要一条跨越隔离边界的通道。

把通道拆开来看，Linux 提供的所有通信方式最终都落在三种中介形态上：一种是把数据放进双方都能访问的内核对象，一种是把同一块物理内存同时映射进两个地址空间，还有一种是把数据写进双方都能访问的外部介质。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["进程 A"] -->|"write 一次拷贝"| K["内核对象：管道 / 消息队列 / socket 缓冲区"]
    K -->|"read 一次拷贝"| B["进程 B"]
    A -->|"mmap 映射"| M["共享物理内存页"]
    M -->|"同一批物理页"| B
    A -->|"文件或网络 I/O"| F["外部介质：文件 / 磁盘 / 网络"]
    F -->|"读写"| B

    classDef proc fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef mid fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef mem fill:#ffb86c,stroke:#ff79c6,color:#282a36
    class A,B proc
    class K,F mid
    class M mem
```

如图 1 所示，前两条路径的差别可以用拷贝次数来度量：内核对象方案要走「用户态到内核、内核再到用户态」两次拷贝，共享内存方案在建立映射之后可以直接读写同一批物理页，拷贝次数为零，外部介质方案的代价则取决于文件系统缓存与网络协议栈的实现。

这也是共享内存为什么在所有 IPC 机制里吞吐最高，因为它把数据通路缩到了内存带宽的水平，传 1 字节与传 1 MB 的差别只在于写内存的时间，而不在于「传递」这个动作本身。

不过共享内存并非没有代价，它只负责映射，不负责告诉任何一方「数据写完了」，两个进程同时改写同一块内存会读到写到一半的内容，同步的责任因此全部落在应用自己身上。

内核对象方案看起来慢一些，但内核替你把同步、排队、流控、访问控制与生命周期管理都接了过去：读空管道会睡眠、写满缓冲区会等待、对端关闭会收到通知、进程退出后 fd 自动释放。

**进程隔离没有消灭通信需求，它只是把通信变成了一件必须由内核或应用显式承担成本的事情。**

如果没有内核对象这一层，两个进程就只能自己约定一块共享内存，再各自实现环形缓冲区、等待队列、权限校验与崩溃清理，这相当于在每个应用里重造一个缩小版的内核。

内核对象方案也不是免费的，数据穿过内核缓冲区意味着至少两次拷贝，而且缓冲区本身占用内核内存，一旦读端长期不取，写端就会在等待队列上睡眠，这些开销最终都会体现在延迟与吞吐上。

**内核对象把同步责任接了过去，共享内存把同步责任留给了应用。**

因此，选择 IPC 机制的第一个问题不该是「哪一个最快」，而该是你愿意把哪些责任交给内核，又愿意自己接管哪些复杂度。

还有一个容易被忽略的边界是命名空间：System V IPC 对象与 POSIX 消息队列按 IPC Namespace 隔离，Unix Domain Socket 的抽象名字与网络命名空间绑定，共享内存文件则受挂载命名空间里的 `/dev/shm` 影响，同一条通信路径在容器里与宿主机上可能根本不是同一批对象。

接下来，我们就从历史讲起，看看这些接口为什么会分成 System V 与 POSIX 两代，以及它们各自把哪些设计留在了内核里。

## 三代 IPC 的接口演化：从 key 到文件描述符

Unix 诞生之初只有两个通信机制，管道由 Doug McIlroy 在 1973 年前后提出并实现，动机来自 shell 的管道操作符，让前一个程序的输出直接变成后一个程序的输入；信号则在更早的 Unix 版本里就存在，用来做异步事件通知。

这两个机制的设计都极其克制，管道只提供一段字节流与阻塞语义，信号只提供一个编号与异步投递，它们没有复杂的数据结构，却覆盖了 Unix 组合工具最核心的场景。

到了 1980 年代，AT&T 在 System V 里引入了一整套 IPC：消息队列、信号量与共享内存，合称 System V IPC，它们共享一个很有时代特征的设计，就是先用一个 `key` 定位对象，再拿到一个整数标识符。

```c
/* System V IPC 的典型调用序列 */
key_t key = ftok("/tmp/somefile", 'A');            /* 由路径与项目 ID 生成 key */
int shmid = shmget(key, 4096, IPC_CREAT | 0666);   /* 用 key 获取或创建共享内存段 */
void *addr = shmat(shmid, NULL, 0);                /* 把段映射进当前进程的地址空间 */
```

上面这段代码里，`ftok` 只是把一条路径和设备号杂凑成一个 key，内核并不理解路径的含义，接着 `shmget` 按 key 在 IPC 命名空间里查找或创建对象，最后 `shmat` 真正建立映射，这也是「先用名字找到对象、再把对象拿到手」的第一步。

这些对象都存放在内核里，进程可以用 `ipcs` 查看，用 `ipcrm` 删除，也可以用 `/proc/sysvipc/` 直接读结构化字段。

`ftok` 生成 key 的过程本质上是一次杂凑，不同路径完全可能算出相同的 key，因此生产程序常用 `IPC_PRIVATE` 创建只由创建者及其子进程继承的私有对象，把命名问题留给更高层的应用协议去解决。

正因为两套接口长期并存，定位 IPC 资源时往往要同时看两处：System V 的对象用 `ipcs` 与 `/proc/sysvipc/` 查询，POSIX 的对象则表现为 `/dev/shm`、`/dev/mqueue` 或挂载点里的文件，而容器里的 IPC Namespace 会把这两套视图分别切分。

```bash
$ ipcs -m
------ Shared Memory Segments --------
key        shmid      owner      perms      bytes      nattch     status
0x01024b3a 0          postgres   600        134217728  12

$ cat /proc/sysvipc/shm
       key      shmid perms        size  cpid  lpid nattch   uid   gid  cuid  cgid      atime      dtime      ctime
  16951162          0   600   134217728  8123  8402     12  1000  1000  1000  1000  1766300000          0  1766200000
```

可以看到，`ipcs` 与 `/proc/sysvipc/shm` 给出的字段是同一份内核数据，`nattch` 表示当前附着到这段共享内存的进程数，`key` 为 0 通常表示用 `IPC_PRIVATE` 创建的私有段，只有创建者及其子进程能通过继承的标识符访问。

System V IPC 给运维留下过不少麻烦，其中最典型的是对象生命周期与进程解耦：一个程序异常退出后，它创建的共享内存段与消息队列不会自动消失，而会一直留在内核里，直到有人显式调用 `IPC_RMID` 或者机器重启。

第二条麻烦是接口风格与「一切皆文件」不一致，System V 对象用整数 id 而不是 fd 标识，这意味着它们无法被 `select`、`poll`、`epoll` 统一监听，无法用 `close` 自动释放，也无法通过 Unix Domain Socket 传给另一个进程。

1993 年前后，POSIX.1b 定义了新一代 IPC 接口，把对象纳入文件系统视图，并统一改成名字加文件描述符的形态，这个变化看起来只是换了套 API，实际上改掉的是对象的身份与生命周期模型。

POSIX 共享内存用 `shm_open` 打开一个以斜杠开头的名字，Linux 上的实现最终对应 `/dev/shm` 里的 tmpfs 文件；POSIX 消息队列用 `mq_open` 打开名字，在 `/dev/mqueue` 下也能看到对应的文件；POSIX 信号量则用 `sem_open` 创建命名信号量。

这些接口带来三个直接好处：名字可以用 `ls`、`rm` 这类已有工具管理，返回的文件描述符可以交给 `mmap`、`epoll` 或 `SCM_RIGHTS` 继续使用，而 `shm_unlink`、`mq_unlink`、`sem_unlink` 让名字的存在与对象的存活解耦，已经打开或映射的进程仍可继续使用，直到最后一个引用消失才真正释放。

这个语义与普通文件的 `unlink` 完全一致，也就是说，一个进程崩溃后残留的对象问题从「需要管理员定期清理」变成了「内核按引用计数自动收尾」，这是 POSIX IPC 相对 System V 最实质的进步。

**POSIX IPC 真正改变的，是让 IPC 对象拥有了与普通文件一致的命名与引用语义。**

那为什么 System V IPC 至今没有被删除呢？一部分原因是存量代码，很多老系统与数据库仍然依赖这些接口，另一部分原因是它有两项能力至今没有完全对等的替代。

一项是 `semop` 可以一次原子地操作多个信号量，用数组描述「同时申请多个资源、同时释放多个资源」，这在实现复杂的资源分配协议时很有用；另一项是 `SEM_UNDO`，进程异常退出时内核会撤销它尚未归还的信号量操作，避免把其他进程永久卡死。

PostgreSQL 的共享内存就是一个常被引用的例子，它早期依赖 System V 共享内存承载 `shared_buffers`，而较新的版本在 `shared_memory_type` 配置里提供了 `mmap` 与 `sysv` 两种选择，并且默认转向了 `mmap`，这说明两套接口并不是简单的「新的淘汰旧的」，而是能力与习惯长期并存。

在容器环境里，System V IPC 对象还多了一层命名空间边界，每个 IPC Namespace 有自己的一套 `shmid`、`semid` 与 `msqid`，你在容器里看到的 `ipcs` 列表与宿主机是两套账，排查跨容器通信问题时要先确认两边是否处在同一个 IPC Namespace 里。

理解了接口的代际差异，我们就可以进入具体机制了，先从最古老也最常用的管道开始，看看一块环形缓冲区是怎么把「写」和「读」两个动作接起来的。

## 管道：环形缓冲区上的四条语义

管道的本质简单到可以用一句话说完：一块内核内存，加上两个文件描述符。

```c
int fd[2];
pipe(fd);      /* fd[0] 是读端，fd[1] 是写端；pipe2 还能传入 O_CLOEXEC 与 O_NONBLOCK */
```

调用之后，`fd[0]` 与 `fd[1]` 分别指向同一个内核管道对象的读端与写端，内核用 `struct pipe_inode_info` 描述这个对象，它里面最核心的字段是一组环形排列的 `struct pipe_buffer`。

```c
/* include/linux/pipe_fs_i.h，kernel 6.6，节选简化 */
struct pipe_inode_info {
    struct mutex mutex;          /* 串行化读写与容量调整 */
    unsigned int head;           /* 写指针：下一个要写入的槽位 */
    unsigned int tail;           /* 读指针：下一个要读取的槽位 */
    unsigned int ring_size;      /* 环形缓冲区有多少个槽位 */
    unsigned int readers;        /* 读端引用计数 */
    unsigned int writers;        /* 写端引用计数 */
    unsigned int files;          /* 打开的端点总数 */
    struct pipe_buffer *bufs;    /* 指向 pipe_buffer 数组 */
    struct wait_queue_head rd_wait;
    struct wait_queue_head wr_wait;
};

struct pipe_buffer {
    struct page *page;           /* 这一槽指向的物理页 */
    unsigned int offset;         /* 页内起始偏移 */
    unsigned int len;            /* 有效字节数 */
    const struct pipe_buf_operations *ops; /* 页的释放与确认回调 */
    unsigned int flags;
    unsigned long private;
};
```

这段结构体里有两点值得注意：第一，管道并不在每次写入时新分配一块连续内存，而是按页持有 `struct page` 引用，读写推进的是 `head` 与 `tail` 两个下标；第二，`ops` 回调让同一个管道既能装来自匿名页的普通数据，也能装来自 Page Cache 的文件页，后者正是 `splice` 能零拷贝复用管道的基础。

管道写入还有一个减少分配的细节：如果上一个槽位里的页还有剩余空间，且页的操作表允许合并，新写入会直接追加到同一页的尾部，而不是申请新页，这种合并让连续的小块写入不必一槽一页地推进，但也意味着一次写入的边界不一定对应一个 `pipe_buffer`。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    W["写端 fd[1]"] -->|"write：拷贝到 page 并推进 head"| RING["环形数组 bufs[ring_size]"]
    RING -->|"read：从 tail 拷贝并推进 tail"| R["读端 fd[0]"]
    RING -.->|"head == tail 且 writes 未满"| EMPTY["空：读端进程睡眠"]
    RING -.->|"下一槽位被未读数据占用"| FULL["满：写者睡眠"]
    W -.->|"writers 减到 0"| EOF["读空后返回 0，表示 EOF"]
    R -.->|"readers 减到 0"| SIG["写者收到 SIGPIPE"]

    classDef app fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef ring fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef state fill:#ffb86c,stroke:#ff79c6,color:#282a36
    class W,R app
    class RING ring
    class EMPTY,FULL,EOF,SIG state
```

如图 2 所示，管道的读写围绕环形缓冲区推进，空与满分别对应读等待队列与写等待队列，两个端点的引用计数则决定了 EOF 与 `SIGPIPE` 这两个终止条件。

现代内核的管道默认容量是 16 个页，也就是 64KB，这个默认值来自 2.6.11 之后的调整，早期内核只有 8 个页；你可以通过 `F_GETPIPE_SZ` 读取当前容量，也可以用 `F_SETPIPE_SZ` 调整，但单根管道的上限受 `/proc/sys/fs/pipe-max-size` 限制，默认是 1MB。

```bash
$ cat /proc/sys/fs/pipe-max-size
1048576

$ cat /proc/sys/fs/pipe-user-pages-soft
16384

$ cat /proc/sys/fs/pipe-user-pages-hard
0

$ python3 -c 'import os,fcntl; r,w=os.pipe(); print(fcntl.fcntl(w,fcntl.F_GETPIPE_SZ))'
65536
```

上面输出里的 65536 就是默认的 64KB，`pipe-max-size` 决定单个管道最多能扩到多大，而 `pipe-user-pages-soft` 与 `pipe-user-pages-hard` 是内核对普通用户所有管道页数的软硬限额，软限额默认 16384 页，硬限额为 0 表示不额外限制；超过软限额后新建或扩容管道会受到限制，只有具备 `CAP_SYS_RESOURCE` 的进程才能越过 `pipe-max-size` 继续放大。

`pipe2` 还提供了几个常用标志：`O_CLOEXEC` 让管道 fd 在 `exec` 时自动关闭，`O_NONBLOCK` 让读写改为非阻塞，较新的内核还支持 `O_DIRECT` 的报文模式，让每次 `read` 最多返回一次 `write` 写入的数据，用管道传递有边界的消息时可以少写一层长度前缀。

在事件循环里使用管道时，通常把读端设为非阻塞并加入 `epoll`，写端根据业务决定是否阻塞；只要所有端点都设置了 `O_CLOEXEC`，`exec` 之后的程序就不会意外继承管道的写端而让 EOF 迟迟不到。

这里要提醒一句，把管道容量调大并不是免费的优化：更大的缓冲区确实能吸收写入突发，让写者少睡眠，但它也会增加数据在管道里的驻留时间，并让管道占用更多无法回收的内存页，延迟敏感的场景反而可能因此变差。

管道最著名的一条语义是写入原子性，POSIX 规定当一次写入的字节数不超过 `PIPE_BUF` 时，这次写入要么完整出现在管道里，要么因为空间不足而阻塞，不会与其他写者的数据交错；Linux 的 `PIPE_BUF` 定义在 `include/uapi/linux/limits.h` 里，值是 4096。

如果写入量超过 `PIPE_BUF`，内核就可以分批写入，写者在缓冲区满时先写入能写入的部分，剩下的字节留在阻塞状态等待空间，另一写者的数据就有机会插到中间，这就是多进程并发写同一根管道时消息被撕碎的原因。

**PIPE_BUF 不是性能参数，而是多写者场景下消息不被撕碎的唯一保证。**

对于非阻塞写入，规则还要再细分一层：不超过 `PIPE_BUF` 的写入在空间不足时返回 `EAGAIN` 而不是部分写入，超过 `PIPE_BUF` 的写入则可能返回已经写进去的字节数，调用方必须自己处理剩余部分。

管道的阻塞语义可以概括成四种情形：读空管道时读端进程睡眠，直到有数据或所有写端关闭；读一个所有写端都已关闭且缓冲区为空的管道时返回 0；写一个缓冲区已满且仍有读端的管道时写者睡眠；写一个读端已全部关闭的管道时收到 `SIGPIPE`。

**管道的阻塞与唤醒依赖读写等待队列，而不是把 CPU 花在轮询上。**

最后一条是管道最常见的陷阱，因为 `SIGPIPE` 的默认动作是终止进程，一个往已关闭管道里写数据的进程会直接被杀掉，经典场景就是 `head` 读够几行后退出，上游仍在不断输出的程序立刻收到 `SIGPIPE` 而死亡。

```c
/* 忽略 SIGPIPE，改为检查 write 的返回值与 errno */
signal(SIGPIPE, SIG_IGN);
ssize_t n = write(fd, buf, len);
if (n < 0 && errno == EPIPE) {
    /* 对端已经关闭读端，按业务语义收尾 */
}
```

上面这段代码做了两件事：先把 `SIGPIPE` 的处理方式改成忽略，让内核不再按默认动作杀进程，再在 `write` 返回 `-1` 时识别 `EPIPE`；需要注意的是，忽略之后你必须自己处理 `EPIPE`，否则进程虽然没死，却会继续往一个永远写不进去的管道里写数据。

这个机制并不只属于管道，向已关闭的 socket 写入同样会产生 `SIGPIPE`，socket 接口额外提供了 `send(..., MSG_NOSIGNAL)` 让单次调用不触发信号，而 `sendfile` 一类调用则会受调用方进程的信号处理设置影响。

与 `SIGPIPE` 成对出现的是 EOF，管道上的 `read` 返回 0 的条件非常精确：缓冲区为空，并且所有持有写端的进程都已经关闭写端，内核判断这件事的依据就是 `pipe_inode_info` 里的 `writers` 引用计数。

「所有」这两个字是许多阻塞 bug 的来源，因为 `fork` 会让子进程继承父进程的全部 fd，如果父进程创建管道后 fork 出两个子进程，其中一个子进程打算读数据，另一个子进程从未打算写数据却没有关闭写端，读端进程就永远等不到 EOF。

```c
int fd[2];
pipe(fd);
if (fork() == 0) {          /* 子进程 1：读端 */
    close(fd[1]);           /* 必须关掉不用的写端 */
    char buf[64];
    while (read(fd[0], buf, sizeof(buf)) > 0)
        process(buf);
    close(fd[0]);
    exit(0);
}
/* 父进程与子进程 2 都必须关闭 fd[0]，并在不再写入时关闭 fd[1] */
```

上面这段代码把「不用就关」写成了显式动作，读端进程关掉写端、写端进程关掉读端，才能让内核对 `writers` 与 `readers` 的计数准确归零；如果子进程 2 继承了 `fd[1]` 却不关闭，哪怕它一个字节都不写，读取方的 `read` 也会永远停在睡眠状态。

还有一个与管道同源的对象是命名管道 FIFO，匿名管道只能在 `fork` 之前创建、靠继承让亲缘进程共享端点，而 FIFO 在文件系统里有一个路径，任何有权限的进程都可以打开它，`mkfifo /tmp/myfifo` 创建出来的文件类型是 `p`，数据仍然只经过内核缓冲区，不落磁盘。

FIFO 的打开语义也带着阻塞：以读方式打开一个尚无写者的 FIFO 会等待，直到有写者打开它，反之亦然；使用 `O_NONBLOCK` 时，只读打开可以立即成功，而只写打开在没有读端时会失败并返回 `ENXIO`，这两种行为在脚本与容器入口里经常造成「命令卡住不动」或「打开失败」的现象。

管道还有一个不太为人知的用途，就是充当内核里的数据中转站，`splice` 系统调用允许在两个文件描述符之间移动数据，但要求其中至少一端是管道，于是常见的做法是先把文件页 `splice` 进管道，再从管道 `splice` 到 socket。

```c
/* 文件内容经管道送到 socket，数据不需要经过用户态 */
while (remaining > 0) {
    ssize_t n = splice(file_fd, NULL, pipe_fd[1], NULL, 65536, SPLICE_F_MOVE);
    if (n <= 0) break;
    splice(pipe_fd[0], NULL, sock_fd, NULL, n, SPLICE_F_MOVE);
    remaining -= n;
}
```

这段循环里，文件到管道的那一步把 Page Cache 里的页引用挂进 `pipe_buffer`，管道到 socket 的那一步再把同一批页交给网络发送路径，数据本身没有在用户态与内核之间来回复制，关于这条零拷贝路径与 `vmsplice`、`tee` 的完整数据流，我在 [[Linux/网络协议栈与套接字/05 零拷贝技术全景——sendfile、splice 与 DMA gather|零拷贝技术全景]] 那一篇里已经详细拆过。

你需要明确的是，`splice` 省掉的是用户态拷贝，它并没有省掉管道这个中转站，管道缓冲区仍然是数据路径上的一环，所以它适合「数据不需要在用户态加工」的转发场景，一旦你要在发送前解压或加密，数据还是得进入用户缓冲区。

从设计上看，管道把「单向字节流」这个最小抽象做到了极致，内核没有为每一对进程发明一种专用通道，而是提供了一块可复用的环形缓冲区，让 shell、日志采集、容器 init 与零拷贝转发都能在它上面搭出自己的协议。

不过管道只能传字节流，既没有消息边界，也没有办法携带「发生了一件事」这种异步语义，接下来我们就看看内核如何用信号补上后者，以及信号为什么很难单独承担 IPC。

## 信号与信号量：异步通知和同步原语

信号是 Unix 里最古老的异步通知机制，它在内核里的投递路径是这样的：发送方调用 `kill`、`tgkill` 或 `tkill`，内核把信号挂到目标线程组或目标线程的 pending 集合上，等目标从内核态返回用户态、或者正在睡眠而被唤醒时，再检查是否有未阻塞的信号需要交付。

为了让「挂起」这件事在多线程环境下也成立，内核在 `task_struct` 里维护每个线程自己的 `pending`，在 `signal_struct` 里维护整个线程组共享的 `shared_pending`，进程级信号进入共享队列，线程级信号进入具体线程的队列，`sigaction` 设置的处理函数则由整个线程组共享。

信号还会打断系统调用，默认情况下被信号打断的阻塞系统调用会返回 `EINTR`，除非处理函数设置了 `SA_RESTART` 让内核自动重启；这一点让信号处理与系统调用重试逻辑耦合在一起，也是不少程序在收到无关信号后出现短读、短写或 `EINTR` 报错的原因。

Linux 把信号分成两类，标准信号是 1 到 31 号，它们用位图记录是否挂起，同一个信号在未交付之前再次到达会被合并，实时信号是 32 到 64 号，它们按队列排队、可以携带数据，并且按信号编号从小到大交付。

这个差别直接决定了信号作为 IPC 的可靠性：标准信号不排队，多个子进程同时退出时父进程可能只收到一次 `SIGCHLD`，多个事件同时发生时你只能知道「至少发生了一次」，却不知道到底发生了几次。

实时信号用 `sigqueue()` 发送，参数里的 `sigval` 可以携带一个整数或指针，接收方用 `sigwaitinfo()` 或 `siginfo_t` 拿到附带的数据，这让信号第一次具备了「带一点上下文」的能力，但它的能力仍然停留在通知层面，不适合承载结构化消息。

**信号适合做「发生了某件事」的通知，不适合做「把这件事的数据带过去」的载体。**

除了不携带数据，信号还有一层限制来自处理上下文：信号处理函数可能在任意时刻打断主流程，内核只保证它运行在用户态，不保证它运行时全局状态一致，因此处理函数里只能调用 async-signal-safe 的函数，`malloc`、`printf`、加锁这类操作都不安全。

Linux 2.6.22 引入的 `signalfd` 提供了一条绕开这个限制的路径：先把感兴趣的信号阻塞住，再创建一个绑定到该信号集的文件描述符，信号到达时 fd 变为可读，程序在普通的事件循环里用 `read` 取走 `struct signalfd_siginfo`。

```c
/* 把 SIGUSR1 与 SIGTERM 变成文件描述符事件 */
sigset_t mask;
sigemptyset(&mask);
sigaddset(&mask, SIGUSR1);
sigaddset(&mask, SIGTERM);
sigprocmask(SIG_BLOCK, &mask, NULL);        /* 必须先阻塞，否则信号会走默认处理 */

int sfd = signalfd(-1, &mask, SFD_NONBLOCK | SFD_CLOEXEC);
/* 之后把 sfd 加入 epoll，事件到达时 read 出 signalfd_siginfo */
```

上面这段代码的关键在 `sigprocmask` 那一步，如果信号没有被阻塞，它仍然会按默认动作或 `sigaction` 注册的处理函数交付，`signalfd` 收不到；阻塞之后信号进入 pending 队列，`signalfd` 只是在读取时把这批 pending 信号取出来，等于把异步处理改成了同步事件。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant S as 发送方
    participant K as 内核信号队列
    participant P as 目标进程
    participant E as epoll 事件循环
    S->>K: kill / tgkill
    K->>K: 写入 pending 或 shared_pending
    alt 目标阻塞了该信号
        K->>P: 保持挂起
        P->>E: signalfd 变为可读
        E->>K: read(sfd, &si, sizeof(si))
        K-->>E: 返回 signalfd_siginfo
        E->>E: 在普通上下文处理事件
    else 目标未阻塞该信号
        K->>P: 交付信号，执行处理函数或采用默认动作
    end
```

如图 3 所示，`signalfd` 并没有改变信号的产生与排队方式，它改变的是信号的消费方式：进程先把信号阻塞在内核里，再通过一个可读的 fd 把消费动作拉回自己的主循环，从而避开了 async-signal-safe 的限制。

读取 `signalfd` 时每次返回一个 `struct signalfd_siginfo`，其中包含信号编号、发送者 PID、UID 与 `si_code` 等字段，缓冲区的长度必须至少容纳一个结构体，否则 `read` 会返回 `EINVAL`；要观察进程当前挂起与阻塞了哪些信号，可以读 `/proc/<pid>/status` 里的 `SigPnd`、`ShdPnd` 与 `SigBlk` 三个字段。

`signalfd` 也有清楚的边界：`SIGKILL` 与 `SIGSTOP` 不能被阻塞也不能被捕获，它们永远不会出现在 `signalfd` 里；信号的合并语义也不会因为换了消费方式而改变，标准信号仍然只保留一位；多线程程序里还要分清发往进程的信号与发往线程的信号，线程级信号需要定向到具体线程才会被对应线程的 `signalfd` 取走。

信号队列本身也有上限，内核按用户的 `RLIMIT_SIGPENDING` 限制挂起信号的数量，实时信号队列同样受这个限制，队列满时 `sigqueue` 会返回 `EAGAIN`，这也是把信号当成可靠事件通道时必须处理的一种失败。

还有一个现场很常见的坑是信号编号冲突，第三方库、运行时或容器 init 可能占用 `SIGUSR1`、`SIGUSR2` 或 `SIGRTMIN` 附近的实时信号，应用自定义信号之前先确认依赖库用了哪些信号，比事后排查行为异常要省力得多。

把信号的能力边界收拢一下：它能告诉你「某件事发生了」，却不能告诉你「这件事带了多少数据」，它能唤醒一个睡眠中的进程，却不能保证每件事都有一次独立通知，因此工程上更可靠的组合通常是「用共享内存或消息队列传数据，用信号、eventfd 或管道做通知」。

与信号不同，信号量从一开始就不是用来传数据的，它解决的是同步问题：E. W. Dijkstra 在 1965 年提出的信号量只有两个原子操作，P 操作把计数减一并在不可用时阻塞，V 操作把计数加一并在有等待者时唤醒其中一个。

Linux 同时提供了 System V 与 POSIX 两套信号量接口，前者用 `semget` 创建、`semop` 操作，支持一次操作多个信号量，也支持 `SEM_UNDO` 让内核在进程退出时撤销未归还的操作；后者用 `sem_open` 创建命名信号量或 `sem_init` 创建无名信号量，接口更接近线程同步原语。

```c
/* POSIX 命名信号量：进程之间共享的计数与互斥 */
sem_t *sem = sem_open("/shm_ready", O_CREAT, 0600, 1);
sem_wait(sem);          /* P：计数减一，必要时阻塞 */
/* 访问共享内存中的临界区 */
sem_post(sem);          /* V：计数加一，唤醒等待者 */
```

上面这段代码展示的是命名信号量的典型用法，`sem_open` 的名字在 glibc 的实现里通常会落在 `/dev/shm/sem.<name>` 这样的 tmpfs 文件上，因此它天然可以被没有亲缘关系的进程通过同一个名字找到，生命周期也由 `sem_unlink` 控制。

命名信号量的名字同样存在于 tmpfs 里，`sem_unlink` 删除名字之后，已打开的信号量仍会活到最后一个引用关闭；无名信号量则更像一块放在共享内存里的计数器，双方必须先把这块内存映射好，再在同一地址上初始化它。

无名信号量则是另一条路径，`sem_init(&sem, 1, 1)` 把信号量放在一块共享内存里，让多个进程直接操作同一地址，glibc 在 Linux 上通常用 futex 实现它的等待与唤醒，无竞争时 P 与 V 只是用户态的原子操作，只有需要睡眠或唤醒时才进入内核。

这也是为什么「共享内存加信号量」是经典搭配：共享内存负责数据通路，信号量负责告诉双方何时可以读写，内核只在真正发生竞争时才介入；关于 futex 的等待队列、优先级继承与 RCU 的机制，我会在下一篇文章里展开。

需要注意的是，信号量只提供「计数与互斥」的语义，它并不解决共享内存里的数据布局与崩溃恢复问题，如果一个进程拿着信号量崩溃了，其他进程可能永远等不到 V 操作，这时要么靠 `SEM_UNDO`，要么靠带健壮属性的互斥锁，要么在协议里设计超时与重试。

到这里，通知与同步这两块拼图都有了，但真正决定 IPC 吞吐的还是数据放在哪里，接下来我们就进入共享内存，看看零拷贝的收益与代价分别落在谁身上。

## 共享内存与消息队列：零拷贝与消息边界

共享内存的原理可以用一句话说清楚：让两个进程的页表把不同的虚拟地址映射到同一批物理页框上，写入方写进这块内存的字节，读取方在另一个地址上就能看到，中间没有任何复制。

这个机制依赖的是虚拟内存最基础的能力，每个进程有独立的页表，页表项可以把虚拟页映射到任意物理页框，内核只要在两个进程的页表里为同一批物理页建立映射，隔离就被开了个受控的口子。

最轻量的用法是匿名共享映射，`mmap` 加上 `MAP_SHARED | MAP_ANONYMOUS` 创建一块共享区域，然后在 `fork` 之前完成映射，父子进程继承同一份映射，彼此的写入互相可见。

```c
/* 匿名共享映射：必须在 fork 之前建立，子进程继承映射 */
void *shm = mmap(NULL, 4096, PROT_READ | PROT_WRITE,
                 MAP_SHARED | MAP_ANONYMOUS, -1, 0);
if (fork() == 0) {
    /* 子进程写入同一批物理页，父进程能读到 */
}
```

这段代码里最关键的是 `MAP_SHARED`，如果把它换成 `MAP_PRIVATE`，`fork` 后的写入会触发写时复制，父子进程各自拿到一份副本，彼此的修改就再也看不见了；把这两个标志搞混是共享内存相关 bug 里最常见的一类。

需要让没有亲缘关系的进程共享内存时，就要用到命名共享内存，POSIX 接口是 `shm_open` 加 `mmap`，Linux 上的实现基于 tmpfs，对象表现为 `/dev/shm` 下的一个文件。

```c
/* 创建并映射一块命名共享内存 */
int fd = shm_open("/metrics_ring", O_CREAT | O_RDWR, 0600);
ftruncate(fd, 1 << 20);                     /* 必须先设置大小，否则 mmap 后访问会 SIGBUS */
void *p = mmap(NULL, 1 << 20, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
shm_unlink("/metrics_ring");                 /* 删掉名字，已建立的映射仍然有效 */
```

上面这段代码里有三个顺序不能乱：先 `shm_open` 拿到 fd，再 `ftruncate` 把对象扩到需要的大小，最后 `mmap` 建立映射；`shm_unlink` 删掉的是名字而不是对象本身，已经映射的进程仍可继续使用，直到最后一个映射解除、fd 关闭，内核才释放这块内存。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["进程 A 虚拟地址 0x7f00..."] --> PTA["A 的页表"]
    B["进程 B 虚拟地址 0x7f80..."] --> PTB["B 的页表"]
    PTA -->|"映射到同一物理页框"| PF["物理页框（tmpfs 或匿名页）"]
    PTB -->|"映射到同一物理页框"| PF
    PF -->|"没有 swap 后端时不可回收"| MEM["计入 Shmem 与 cgroup 内存账"]
    S["信号量 / futex / 原子变量"] -.->|"必须由应用选择的同步机制"| PTA
    S -.-> PTB

    classDef proc fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef page fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef mem fill:#ffb86c,stroke:#ff79c6,color:#282a36
    class A,B,S proc
    class PTA,PTB page
    class PF,MEM mem
```

如图 4 所示，共享内存只建立了页表到物理页的映射，同步动作并不在内核的映射路径里，需要应用自己用信号量、futex 或原子变量补上；同时这批物理页在内存账上通常记作 `Shmem`，属于页缓存的一部分，在容器里也会计入 cgroup 的内存用量。

`/dev/shm` 的实现细节直接决定了它的运维表现，它本质上是一个 tmpfs 挂载点，内容放在内存与 swap 里而不是磁盘上，因此一个把 `/dev/shm` 写满的系统表现出的症状是内存不足而不是磁盘不足。

```bash
$ df -h /dev/shm
Filesystem      Size  Used Avail Use% Mounted on
tmpfs            63G     0   63G   0% /dev/shm
```

上面输出里的 63G 来自 tmpfs 的默认大小，通常是物理内存的一半，具体取决于挂载时的 `size=` 选项；容器环境里这个值往往小得多，Docker 默认给 `/dev/shm` 的空间是 64MB，多进程共享大块内存的程序进入容器后突然报 `ENOMEM` 或 `SIGBUS`，经常就是撞上了这个容器级的挂载上限。

POSIX 共享内存的名字必须以斜杠开头，且名字里不能再有斜杠，`shm_open("/a/b")` 会失败；System V 共享内存则受 `/proc/sys/kernel/shmmax`（单段最大字节数）、`shmall`（所有段合计页数）与 `shmmni`（段数量）约束，`ipcs -l` 可以把这些限制列出来。

还有一层边界来自记账，tmpfs 页没有磁盘后端，回收时不能像干净的文件页那样直接丢弃，只能换出到 swap 或者一直留在内存里，关于页缓存与 `Shmem` 的记账口径，我在 [[Linux/文件系统与存储/03 Page Cache 与脏页回写——Linux 为什么用内存缓存磁盘|Page Cache 与脏页回写]] 那一篇里已经讲过。

System V 共享内存走的是另一套接口，`shmget` 用 key 或 `IPC_PRIVATE` 创建段，`shmat` 建立映射，`shmdt` 解除映射，`shmctl(IPC_RMID)` 删除段，段的元数据可以从 `ipcs -m` 与 `/proc/sysvipc/shm` 里读到。

```c
/* System V 共享内存：创建、映射、解除映射、删除 */
int shmid = shmget(IPC_PRIVATE, 1 << 20, IPC_CREAT | 0600);
void *p = shmat(shmid, NULL, 0);
/* 使用共享区 */
shmdt(p);
shmctl(shmid, IPC_RMID, NULL);
```

上面这段代码与 POSIX 版本的区别在生命周期：`shmctl(IPC_RMID)` 只给段打上待删除标记，只有所有附着进程都 `shmdt` 或退出之后，段才会真正释放，而如果程序忘了调用 `IPC_RMID`，段会一直留在内核里，这就是运维人员定期检查 `ipcs -m` 里 `nattch` 为 0 的段并清理的原因。

真实系统里共享内存的用法比教科书上的例子更能说明它的定位，Nginx 用 `ngx_shm_zone_t` 承载限流计数、缓存元数据与连接状态共享，master 进程启动时用匿名共享映射创建，`fork` 出来的 worker 进程共同使用，同步靠自旋锁与原子操作而不是睡眠型锁。

PostgreSQL 用共享缓冲区承载 `shared_buffers`，多个后端进程共享同一份页缓存，同步依赖锁与原子变量；浏览器的渲染进程与主进程之间传递大块图像或快照时，也采用「共享内存放数据、IPC 通道传句柄与通知」的组合，这几个系统的共同点是让共享内存承载「大块、高频、需要共享」的状态，而把控制与通知交给另一条轻量通道。

共享内存真正难的是同步之后的那层一致性，两个进程同时写同一块内存会出现撕裂，读取方可能看到写入方写到一半的数据结构，内存序、缓存一致性与编译器重排都会影响最终结果，单靠 `volatile` 远远不够。

工程上常见的做法是用进程共享的互斥锁或信号量保护临界区，并用原子操作处理简单的标志位与引用计数；如果担心持锁进程崩溃导致其他进程死等，可以使用带健壮属性的进程共享互斥锁，或者在协议里设计超时、版本号与恢复流程。

数据布局是第二层陷阱，共享内存里的结构不能用编译器相关的布局，双方必须约定固定宽度的整数类型、显式的对齐与填充、统一的字节序，并且用偏移量代替指针，否则一方用 32 位编译、另一方用 64 位编译，同一个偏移上的字段就不是同一个字段。

第三个陷阱是版本演进，共享内存区域里通常要放一个魔数与版本号，让新进程识别旧进程留下的格式，并在结构变化时选择重建或降级，否则一次灰度发布就可能让两个版本的程序同时解释同一块内存，产生难以定位的数据错乱。

**共享内存把数据通路压到最短，也把同步与一致性的责任推到了应用层。**

消息队列解决的是另一个维度的问题，管道与字节流 socket 只提供字节流，不保留消息边界，发送方连续写两条消息，接收方可能一次读到两条拼在一起的数据，也可能分两次读到一条消息的两半。

消息队列在内核层面保留消息边界，每次发送是一条独立消息，接收方每次接收也以消息为单位，POSIX 消息队列还支持消息优先级，接收时优先级高的先出队，这让它可以直接表达「紧急消息优先处理」这类需求。

```c
/* POSIX 消息队列：按消息边界收发，并携带优先级 */
mqd_t mq = mq_open("/jobs", O_CREAT | O_RDWR, 0600, &attr);
mq_send(mq, "build", 6, 1);            /* 消息内容 6 字节，优先级 1 */
char buf[64];
unsigned int prio;
ssize_t n = mq_receive(mq, buf, sizeof(buf), &prio);   /* 一次取出一条完整消息 */
```

上面这段代码里，`mq_send` 的 count 是消息长度而不是缓冲区长度，`mq_receive` 每次只返回一条消息，`prio` 带回发送时指定的优先级；在 Linux 上 `mqd_t` 实际上是一个文件描述符，所以它可以用 `epoll` 监听，也可以被放进 fd 表统一管理。

`mq_notify` 的语义比「注册回调」要窄一些：内核只允许一个进程为队列注册通知，而且通知发生在队列从空变为非空的那一刻，如果注册时队列里已经有消息，通知会立即触发；发送方如果希望区分消息类别，还需要自己在消息体里编码类型，POSIX 消息队列只提供优先级，不提供类型字段。

POSIX 消息队列在文件系统里的视图是 `/dev/mqueue`，你可以在那里看到队列的当前状态。

```bash
$ ls -l /dev/mqueue/
-rw-r--r-- 1 app app 80 Dec 21 10:00 jobs

$ cat /dev/mqueue/jobs
QSIZE:6   NOTIFY:0   SIGNO:0   NOTIFY_PID:0
```

上面的 `QSIZE` 是队列中当前消息的总字节数，`NOTIFY_PID` 与 `SIGNO` 对应 `mq_notify` 注册的通知，队列容量与单条消息长度受 `/proc/sys/fs/mqueue/` 下的 `msg_max`、`msgsize_max` 与 `queues_max` 限制，容器里的默认值可能与宿主机不同，上线前核对一遍可以避免「本地正常、容器内失败」。

System V 消息队列用 `msgget`、`msgsnd`、`msgrcv`，消息必须以一个 `long mtype` 开头，内核只认这个类型字段，`msgrcv` 可以按类型选择要取哪一条，这让它天然支持按类别取消息，但结构定义比 POSIX 版本僵硬得多。

System V 消息队列的默认容量也小得多，`msgmax` 限制单条消息最大长度，`msgmnb` 限制单个队列的总字节数，常见默认值分别是 8192 与 16384 字节，而对象同样在进程退出后继续存在，需要 `ipcrm -q` 或 `IPC_RMID` 显式清理。

`msgrcv` 的 `msgtyp` 参数支持三种取值，0 取队首消息，正数取第一条类型匹配的消息，负数取类型小于等于其绝对值的消息中最小的一条，这种按类型选择性接收的能力是 System V 消息队列与 POSIX 版本最明显的语义差异之一。

从今天的实践看，单机上的消息队列使用已经大幅收缩，它原本解决的「有边界、带优先级的进程间消息传递」大多被 Unix Domain Socket 接手，因为后者还额外提供了连接语义、流控与对端断开检测，消息队列更多出现在老代码与资源受限的嵌入式场景里。

那么，如果既要连接语义、又要传递文件描述符与对端身份，该找谁呢？答案就是接下来要讲的 Unix Domain Socket，它把「内核对象」这条路径的能力几乎用满了。

## Unix Domain Socket 与 fd 型 IPC：把通道收进事件循环

Unix Domain Socket 在接口上几乎与 TCP socket 一致，同样用 `socket`、`bind`、`listen`、`accept`、`send`、`recv`，只是地址族是 `AF_UNIX`，数据不经过 IP 层与网络设备，直接在内核里的两个 socket 缓冲区之间搬运。

它的本质是一个内核里的双向通道：两个进程各自持有一个 socket 文件描述符，发送方的数据被拷贝进内核缓冲区，接收方再从缓冲区拷贝到自己的用户态，全程不涉及路由查找、TCP 状态机与校验和。

这也解释了它与 TCP 回环的性能差距，Unix Domain Socket 省掉的是协议处理与网络层的开销，但它并没有省掉数据拷贝，数据仍然要走「发送方用户态到内核、内核到接收方用户态」这两次拷贝，要省掉这两次拷贝需要的是共享内存，而不是换一个 socket 类型。

Unix Domain Socket 有三种类型，`SOCK_STREAM` 提供字节流与连接语义，用法与 TCP 最接近；`SOCK_DGRAM` 保留消息边界，相当于本地数据报；`SOCK_SEQPACKET` 同时提供消息边界、连接与有序保证，语义最完整但使用范围较窄。

地址形式有两种，一种是文件系统路径，`bind` 之后路径上出现一个类型为 `s` 的 socket 文件，连接方通过路径找到它，权限检查走的是文件与目录的权限位；另一种是 Linux 特有的抽象命名空间，地址的首字节是 `\0`，名字不出现在文件系统里，由内核维护。

抽象命名空间的好处是无需处理残留文件，socket 关闭时名字自动消失，也不会出现服务异常退出后新实例 `bind` 报 `Address already in use` 的情况；它的代价是没有文件权限检查，任何能访问该名字的进程都可以连接，因此用抽象命名空间的服务必须自己用 `SO_PEERCRED` 校验对端身份。

排查本地 socket 时可以同时看三处：`ss -x` 列出当前 Unix Domain Socket 的收发队列，`cat /proc/net/unix` 给出地址与状态，`ls -l /proc/<pid>/fd` 则能看出某个进程持有哪些 socket 与管道；当发送方写入很快而接收方消费很慢时，`ss -x` 里的 `Recv-Q` 会持续上涨，这通常说明接收端事件循环被阻塞或缓冲区上限过小。

```c
/* 路径形式与抽象命名空间的地址填写方式 */
struct sockaddr_un addr = {0};
addr.sun_family = AF_UNIX;
strncpy(addr.sun_path, "/run/app.sock", sizeof(addr.sun_path) - 1);

struct sockaddr_un abs = {0};
abs.sun_family = AF_UNIX;
memcpy(abs.sun_path, "\0app.sock", 9);   /* 首字节为 NUL，后面才是名字 */
```

上面两段地址里，路径形式要求程序在启动前清理残留的 socket 文件或者先 `unlink`，抽象形式则把生命周期交给内核；两者的 `addrlen` 计算方式也不同，抽象名字的长度要包含前面的 NUL 字节，写错长度会导致绑定到完全不同的名字上。

Unix Domain Socket 最有价值的能力是传递文件描述符，发送方把目标 fd 放进 `sendmsg` 的控制消息里，类型是 `SCM_RIGHTS`，接收方用 `recvmsg` 取出的不是原进程的 fd 编号，而是自己 fd 表里一个指向同一内核对象的新 fd。

```c
/* 通过 SCM_RIGHTS 把一个 fd 传给对端 */
struct msghdr msg = {0};
char cmsg_buf[CMSG_SPACE(sizeof(int))];
char dummy = 0;
struct iovec io = { .iov_base = &dummy, .iov_len = 1 };
msg.msg_iov = &io;
msg.msg_iovlen = 1;
msg.msg_control = cmsg_buf;
msg.msg_controllen = sizeof(cmsg_buf);
struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
cmsg->cmsg_level = SOL_SOCKET;
cmsg->cmsg_type = SCM_RIGHTS;
cmsg->cmsg_len = CMSG_LEN(sizeof(int));
memcpy(CMSG_DATA(cmsg), &fd_to_send, sizeof(int));
sendmsg(sock, &msg, 0);
```

上面这段代码把 `fd_to_send` 放进控制消息，`sendmsg` 看起来只发送了一个字节的普通数据，真正的负载是内核在控制消息里解析出的文件引用；接收方调用 `recvmsg` 后，内核会在它的 fd 表里安装一个新的 fd，两个 fd 指向同一个 `struct file`，共享文件偏移与打开标志。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant A as 进程 A
    participant K as 内核 scm_fp_list
    participant F as struct file 与引用计数
    participant B as 进程 B
    A->>K: sendmsg(SCM_RIGHTS, fd)
    K->>F: get_file()，引用计数加一
    K->>B: 把 scm 控制消息挂到接收队列
    B->>K: recvmsg()
    K->>B: scm_detach_fds() -> fd_install()
    B-->>B: 得到新 fd，指向同一个 struct file
    B->>F: close(新 fd) 只减少引用计数
    Note over A,F: A 关闭自己的 fd 不会让 B 的 fd 失效
```

如图 5 所示，`SCM_RIGHTS` 传递的不是 fd 编号，而是 fd 背后的 `struct file` 引用，内核在发送时增加引用计数、在接收时把引用安装进接收方的 fd 表，因此发送方随后关闭自己的 fd 不会影响接收方，接收方关闭也不会影响发送方。

这个机制的实现路径在 `net/unix/af_unix.c` 与 `net/core/scm.c` 里，`unix_stream_sendmsg` 解析控制消息后调用 `scm_fp_copy` 把 fd 转成 `struct file` 数组，接收路径上的 `scm_detach_fds` 再把它们安装到接收方的 fd 表；单条消息能携带的 fd 数量有上限，内核里的 `SCM_MAX_FD` 是 253。

接收方在 `recvmsg` 里必须提供足够的控制消息缓冲区，否则控制消息会被截断并设置 `MSG_CTRUNC`，fd 不会被安装；较新的内核还支持 `MSG_CMSG_CLOEXEC`，让接收到的 fd 自动带上 `O_CLOEXEC`，避免它被意外继承给子进程。

**SCM_RIGHTS 传递的不是 fd 编号，而是 fd 背后的 struct file 引用。**

这个能力支撑了很多进程分工架构：负载均衡器把已经建立的连接 fd 交给 worker 进程处理，日志采集器把打开的文件 fd 交给收集进程，容器运行时把进程的 stdout 或共享内存 fd 交给代理，接收方拿到 fd 之后就可以直接读写同一个文件描述符，不需要重新打开路径。

除了文件描述符，Unix Domain Socket 还能传递与验证对端身份，服务端用 `getsockopt` 读取 `SO_PEERCRED`，内核会填写对端的 `pid`、`uid` 与 `gid`，这些值不是对端自己声明的。

```c
/* 服务端读取对端凭证，由内核填写，对端无法伪造 */
struct ucred cred;
socklen_t len = sizeof(cred);
getsockopt(client_fd, SOL_SOCKET, SO_PEERCRED, &cred, &len);
/* cred.pid、cred.uid、cred.gid 可用于本地访问控制 */
```

这里要分清楚 `SO_PEERCRED` 与 `SCM_CREDENTIALS` 的区别：前者返回的是建立连接那一刻的凭证，适合在 `accept` 之后做一次准入判断；后者随消息传递，每条消息都可以带一份发送时的凭证，需要接收方用 `SO_PASSCRED` 打开接收开关，适合在长连接中跟踪身份变化或做消息级审计。

凭证由内核在发送路径上填充，普通进程无法随意伪造，但它的含义受用户命名空间影响，不同用户命名空间之间的映射可能让对端看到的 UID 变成溢出值，跨容器做访问控制时要把这一点考虑进去。

路径形式的 socket 文件还带来一个与权限相关的好处，连接方是否有权连接由文件权限与目录遍历权限共同决定，运维可以把 socket 放在只有特定组可访问的目录里，从而在进入应用层校验之前先做一层粗粒度隔离。

最后来看新一代 fd 型 IPC，过去十几年里 Linux 新增的机制呈现出明显的趋同：它们几乎都返回一个文件描述符，都可以被 `epoll` 监听，都尽量把等待与通知统一到事件循环里。

`eventfd` 在 2.6.22 引入，内核维护一个 64 位无符号计数器，写入一个整数会把计数加上去，读取会返回当前计数并清零，打开时指定 `EFD_SEMAPHORE` 则让每次读取只减一，计数大于零时 fd 可读。

`signalfd` 同样在 2.6.22 引入，把信号集变成可读的 fd；`timerfd` 在 2.6.25 引入，把定时器到期变成可读的 fd，这三者加上 `epoll`，让一个进程可以在同一个循环里同时处理网络事件、信号、定时器与自定义通知。

`memfd_create` 在 3.17 引入，它创建一个没有路径的匿名内存文件，内容放在 tmpfs 里，可以被 `read`、`write`、`mmap`，可以通过 `SCM_RIGHTS` 传给另一个进程，也可以通过 `execveat` 直接执行。

`memfd_create` 默认不允许加密封，必须传入 `MFD_ALLOW_SEALING` 标志，之后才能用 `fcntl` 逐项加锁；密封一旦加上就不能撤销，这也是接收方可以信任这份数据不会被中途改写的根本原因。

它额外提供了密封能力，通过 `fcntl` 加上 `F_SEAL_SHRINK`、`F_SEAL_GROW`、`F_SEAL_WRITE`、`F_SEAL_SEAL` 后，接收方可以相信这份数据在传输之后不会再被发送方改写，这个保证在传递可执行文件或只读镜像时比单纯的共享内存更有价值。

`pidfd` 解决的是 PID 复用带来的竞态，传统做法里父进程收到 `SIGCHLD` 后去 `waitpid`，或者根据一个 pid 去发信号，期间目标退出后 pid 可能已经被新进程复用；`pidfd_open` 在 5.3 引入，返回一个指向特定进程的 fd，`pidfd_send_signal` 在 5.1 引入，进程退出时这个 fd 会变为可读，可以配合 `poll` 与 `waitid(P_PIDFD)` 使用。

`pidfd` 的能力还在扩展，较新的内核提供了 `pidfd_getfd`，允许在具备 ptrace 权限的前提下复制另一个进程的某个 fd，这与 `SCM_RIGHTS` 的传递不同，它是主动从外部获取。

`io_uring` 在 5.1 引入，它把异步 I/O 的提交队列与完成队列放在用户态与内核共享的内存环里，应用把请求写进 SQ、内核把结果写进 CQ，正常路径下不需要为每次 I/O 发一次系统调用，需要唤醒时才借助 `io_uring_enter` 或 `eventfd`。

`io_uring` 也可以注册 `eventfd` 来接收完成通知，或者启用 `SQPOLL` 让内核线程代替应用轮询提交队列，具体可用性取决于内核版本与权限配置；它把「共享内存放数据通路、fd 做轻量通知」这个思路从进程之间扩展到了用户态与内核之间。

```c
/* eventfd 与 pidfd 的常见组合：统一到 epoll 的事件源 */
int efd = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
uint64_t one = 1;
write(efd, &one, sizeof(one));      /* 计数加一，fd 变为可读 */
uint64_t val;
read(efd, &val, sizeof(val));       /* 读回计数值并清零 */

int pidfd = pidfd_open(pid, 0);     /* 5.3+：稳定的进程句柄 */
struct pollfd pfd = { .fd = pidfd, .events = POLLIN };
poll(&pfd, 1, -1);                  /* 目标退出后返回，不会误判 PID 复用 */
```

上面这段代码把两种通知都收进了 fd 语义：`eventfd` 的读写是普通数据结构操作，`pidfd` 把「子进程退出」变成一次可轮询的事件，二者都可以直接注册进 `epoll`，不需要额外的信号处理函数或轮询逻辑。

`eventfd` 的计数器是 64 位无符号数，写入时如果累加会溢出，内核会返回 `EAGAIN` 而不是回绕，因此它可以被用作「最多允许 N 个未处理事件」的配额；`eventfd` 还可以设置 `EFD_SEMAPHORE`，让每次读只取走一个计数，模拟信号量的 V 操作。

**新一代 IPC 的统一方向，是把所有异步事件收进同一个文件描述符与事件循环里。**

这个统一有代价，一次 `eventfd` 通知需要一次 `write` 系统调用，比直接读写共享内存里的计数器要慢，但它换来的是事件循环的统一与编程模型的简单，在绝大多数服务端场景里这笔交易是划算的。

现在，我们把所有机制放在一起，用一张表对照它们的拷贝成本、通知方式与生命周期，方便你在具体场景里快速收敛选项。

| 机制 | 数据形态 | 拷贝次数 | 通知与阻塞 | 生命周期 |
| :--- | :--- | :--- | :--- | :--- |
| 匿名管道 / FIFO | 字节流 | 2 次 | 内核阻塞 / EOF / SIGPIPE | 随端点引用自动释放 |
| POSIX 消息队列 | 带边界的消息 | 2 次 | 可阻塞 / 优先级 / mq_notify | 随名字与最后引用 |
| 共享内存 | 任意结构 | 0 次（建立映射后） | 需应用自建同步 | 随映射与对象引用 |
| Unix Domain Socket | 字节流或数据报 | 2 次 | 连接 / 缓冲 / 事件循环 | 随 socket 关闭 |
| eventfd / 信号 | 计数或事件通知 | 0 到 1 次 | 可读事件或异步投递 | 随 fd 或进程 |

这张表里最容易被忽略的是拷贝次数与同步责任的关系：共享内存的 0 次拷贝不是免费的，它把同步责任全部推给了应用；内核对象方案多走了两次拷贝，但把阻塞、流控与生命周期管理接了过去。

选择 IPC 机制时，可以按三个问题依次收敛：数据是几字节的控制消息还是 MB 级的数据，通信是单向流、双向流还是请求响应，以及你是否需要内核替你处理阻塞、排队与对端断开。

需要传递文件描述符或做本地身份校验时，Unix Domain Socket 几乎是唯一选择；需要大块数据高频交换时，共享内存加信号量或原子操作更合适；需要统一事件循环时，`eventfd`、`signalfd`、`timerfd` 与 `pidfd` 可以让所有等待都走 `epoll`。

一个最常见的误区是把 Unix Domain Socket 当成「没有拷贝的通道」，它省掉的是协议栈开销而不是数据拷贝；另一个误区是把共享内存当成默认答案，忽略了同步、布局与崩溃恢复的复杂度。

把这些机制串起来看，它们其实在回答同一个问题：进程被隔离之后，这条跨越边界的通道应该由谁来维护，内核对象把责任接了过去，共享内存把责任交还给应用，外部介质则把责任交给了文件系统或网络。

关于内核如何实现这些机制内部的同步，比如 futex 的等待队列、自旋锁的争用与 RCU 的宽限期，我们会在下一篇文章里继续展开。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 进程间通信的三种中介形态、System V 与 POSIX 两套接口的演化，以及管道、信号、信号量、共享内存、消息队列、Unix Domain Socket 与 fd 型新接口的内核实现与能力边界。

回顾整条主线，我们先从隔离带来的通信问题出发，看到内核对象、共享物理内存与外部介质三条路径在拷贝次数与同步责任上的分工；接着走进管道，拆开环形缓冲区、`PIPE_BUF` 原子性、`SIGPIPE`、EOF 与 `splice` 这五条语义；然后分析了信号与信号量如何分别承担异步通知与同步原语的角色，以及 `signalfd` 如何把异步处理拉回事件循环；最后落到共享内存、消息队列与 Unix Domain Socket，看清零拷贝的代价、消息边界的价值、`SCM_RIGHTS` 传 fd 的引用语义与 `SO_PEERCRED` 的信任来源。

**Linux 的 IPC 机制并没有打破隔离，它们只是在隔离之上开出的一条条受控通道，每一条通道的形态都由拷贝成本、同步责任与生命周期管理这三笔账共同决定。** 理解这三笔账，你就能在面对一个具体场景时判断该把责任交给内核还是留给自己，也能在排查阻塞、数据错乱与 fd 泄漏时迅速定位到是哪一层机制在起作用。

在下一篇文章 [[Linux/进程与调度/11 内核同步与锁——原子操作、自旋锁、futex 与 RCU|内核同步与锁]] 中，我会继续深入内核的并发控制，看看原子操作、自旋锁、futex 与 RCU 如何在没有锁或极少争用的前提下保证共享数据的一致性。这一段关于 IPC 的讨论就到这里，但进程与调度这一路还没完，我们下一篇见。

## 参考资料

1. Linux Kernel 源码，`fs/pipe.c`、`include/linux/pipe_fs_i.h`：管道环形缓冲区、`PIPE_BUF` 原子写入、`SIGPIPE` 与 `splice` 接口：https://github.com/torvalds/linux
2. Linux Kernel 源码，`ipc/shm.c`、`ipc/msg.c`、`ipc/sem.c`、`ipc/mqueue.c`：System V IPC 与 POSIX 消息队列的实现：https://github.com/torvalds/linux
3. Linux Kernel 源码，`net/unix/af_unix.c`、`net/core/scm.c`：Unix Domain Socket、`SCM_RIGHTS` 与 `SCM_CREDENTIALS` 的实现：https://github.com/torvalds/linux
4. Linux Kernel 源码，`fs/eventfd.c`、`fs/signalfd.c`、`fs/timerfd.c`、`mm/memfd.c`、`kernel/pid.c`：fd 型 IPC 与进程句柄：https://github.com/torvalds/linux
5. Linux man-pages，`pipe(7)`、`fifo(7)`、`unix(7)`、`shm_overview(7)`、`mq_overview(7)`、`signal(7)`、`signalfd(2)`：各机制的语义与限制：https://www.kernel.org/doc/man-pages/
6. Michael Kerrisk，*The Linux Programming Interface*，第 43 至 61 章，No Starch Press，2010。
7. W. Richard Stevens，*Unix Network Programming, Volume 2: Interprocess Communications*，2nd Edition，Prentice Hall，1998。
8. Dennis M. Ritchie 与 Ken Thompson，*The UNIX Time-Sharing System*，Communications of the ACM，1974。
