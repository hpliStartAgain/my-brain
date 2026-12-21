---
title: "01 网络 IO 的本质——从 socket() 到网卡 DMA"
date: 2026-12-21
tags: [Linux, 网络, 性能优化, 内核]
keywords: [socket, struct sock, sk_buff, DMA, 描述符环, 阻塞与非阻塞, 同步与异步, 零拷贝, NAPI, 路由查找]
aliases: [网络 IO 的本质, socket 到网卡 DMA, Linux 网络 IO 路径, 网络 IO 模型]
---

# 01 网络 IO 的本质——从 socket() 到网卡 DMA

**摘要：**

在前面的文章里，我们沿着 Page Cache 与脏页回写的路径，看清了一次 `write()` 从用户缓冲区进入内核页缓存、再等待落盘的完整过程，而今天我们要走的是另一条 IO 路径：从一行 `send()` 出发，看数据如何穿过 VFS、socket 层、TCP/IP 协议栈、qdisc 与网卡驱动，最终由 DMA 引擎搬上物理链路。网络 IO 的难点不在某一段代码，而在整条链路上的分工与交接：文件描述符背后的 `struct file`、`struct socket`、`struct sock` 各自负责什么，`sk_buff` 如何让数据在逐层封装时只加头部而不反复拷贝，发送缓冲区满时进程睡在哪条等待队列上，网卡的中断又如何把「数据到达」变成 `recv()` 的返回。本文还会把阻塞与非阻塞、同步与异步这两组常被混用的概念拆开，落回内核的等待队列与唤醒回调，最后讨论零拷贝与 DMA 的关系，以及 XDP、DPDK 这类内核旁路技术绕过的究竟是哪一段路径。读完之后，你应当能够对着一行收发代码，说出数据此刻在哪一个缓冲区里、由谁在搬运、下一步会被交给谁。

## 一次 send() 的完整路径：从用户态到物理链路

在前面的文章里，我们沿着 Page Cache 与文件系统的路径，看清了一次 `write()` 如何把数据拷贝进内核缓存、再由回写线程异步送到磁盘，也理解了系统调用返回时数据未必已经离开内存，而文件 IO 的终点是块设备队列，网络 IO 的终点是协议栈封好的帧和网卡的发送环，中间每一步都有自己的缓冲与调度。

网络 IO 的起点同样是一行普通的系统调用，终点却不在本地磁盘，而在网卡把电信号或光信号送到物理链路上，因此这条路径比文件写入多出了协议栈、路由、邻居子系统和 DMA 引擎好几段交接，而两者的共同点是系统调用只负责一次内存拷贝，真正的 IO 都发生在调用返回之后。

假设你在一个 C 程序里写下 `send(fd, buf, len, 0)`，它在内核里的主干大致是 VFS、socket 层、TCP、IP、邻居子系统、qdisc 与网卡驱动的一次接力，而数据本身只在进入 `sk_buff` 时被 CPU 拷贝了一次，这里最容易被忽略的就是「只在进入 `sk_buff` 时」这个限定，零拷贝技术正是在这一点上做文章。

反方向的 `recv()` 也不是「从网线上读数据」这么直白：网卡先用 DMA 把收到的帧写进内存中的接收环，硬中断只做确认与调度，协议栈在软中断上下文里逐层解析、排序并放进 `sk_receive_queue`，应用的 `recv()` 只是整条链条上最后被唤醒的一环。

等到数据就绪，唤醒回调通知正在等待的进程，把数据从内核缓冲区拷贝到用户缓冲区，一次 `recv()` 才算完成。

先别急着钻进某一段源码，我们用一个最普通的测试程序，看 `strace` 记录的六个系统调用是怎么排队的。

```bash
$ strace -T -e trace=socket,bind,listen,accept4,recvfrom,sendto ./http-server
socket(AF_INET, SOCK_STREAM, IPPROTO_TCP) = 3 <0.000011>
bind(3, {sa_family=AF_INET, sin_port=htons(8080), sin_addr=inet_addr("0.0.0.0")}, 16) = 0 <0.000009>
listen(3, 128) = 0 <0.000007>
accept4(3, {sa_family=AF_INET, ...}, [16], SOCK_CLOEXEC) = 4 <1.248311>
recvfrom(4, "GET / HTTP/1.1\r\nHost: example\r\n\r\n", 65536, 0, NULL, NULL) = 35 <0.000018>
sendto(4, "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello", 43, 0, NULL, 0) = 43 <0.000014>
```

上面这段输出把每个系统调用的耗时标在了尖括号里，`accept4` 花了约 1.25 秒，说明进程在这里真正睡了下去等待新连接，而 `sendto` 只花了十几微秒，说明它只完成了从用户缓冲区到内核发送队列的拷贝。

这里要记住一个边界：`strace` 看到的是系统调用边界上的时间，它既不能告诉你软中断里花了多少 CPU，也不能证明数据已经到达对端，想知道默认路径上的时间花在哪里，需要把 `perf` 采样、`ss` 的队列计数与 `/proc/net/softnet_stat` 结合起来看。

系统调用的入口本身也值得停留一下：x86-64 上应用通过 `syscall` 指令陷入内核，CPU 切换到内核栈并保存用户态寄存器，再按系统调用号在 `sys_call_table` 里找到 `sendto()` 的入口。

返回时内核通过 `sysret` 回到用户态，这一次特权级切换的成本大约在几百纳秒量级，现代 CPU 的 `PCID` 与 `KPTI` 开关都会影响这笔开销，这也是高频小包场景特别在意系统调用次数的原因。

把发送与接收两个方向的主干画在一张图上，就是下面这张网络 IO 的全局地图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    APP["用户态：send() 与 recv()"] --> VFS["VFS：struct file 与 fd"]
    VFS --> SOC["Socket 层：struct socket"]
    SOC --> PROTO["协议栈：TCP、IP 与邻居子系统"]
    PROTO --> QD["qdisc：发送排队"]
    QD --> DRV["驱动：ndo_start_xmit"]
    DRV --> RING["TX 与 RX 描述符环"]
    RING --> NIC["网卡 DMA 引擎"]
    NIC --> WIRE["物理链路"]
    NIC -.->|"接收完成中断"| DRV
    DRV -.->|"NAPI 软中断"| PROTO

    classDef user fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef kern fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef hw fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class APP user
    class VFS,SOC,PROTO,QD,DRV kern
    class RING,NIC,WIRE hw
```

如上图所示，用户态只与 VFS 和 socket 层打交道，真正的协议处理、排队与硬件搬运都发生在内核与网卡之间，而用户态与内核态之间的边界只有 VFS 这一道门，其余的分层都发生在内核内部。

**网络 IO 本质上是一条从用户缓冲区到网卡硬件的分层流水线，每一层只做自己那一段交接，再把数据交给下一层。**

在这张地图上，有三个坐标必须先钉住：一是文件描述符背后的四级对象链，二是数据在协议栈里赖以存活的 `sk_buff`，三是进程等待数据时究竟睡在哪条队列上。

接下来的几节，我们就沿着对象链、发送、接收与等待这几条线索，把地图上的每一个方框放大来看，把这些坐标钉牢之后，后面所有关于协议栈、缓冲区、epoll 与零拷贝的讨论，都可以落回这张地图上的某个位置。

从代码组织上看，Linux 网络栈的分层与教科书并不是一一对应的：`net/socket.c` 承接 BSD socket 接口，`net/ipv4/` 里同时住着 IP 与 TCP，`net/core/dev.c` 管理网络设备与收发队列，网卡驱动散落在 `drivers/net/` 下，各层之间通过 `struct proto_ops`、`struct proto` 与 `net_device_ops` 三组函数表对接。

如果你还没有读过 [[Linux/网络协议栈与套接字/00 专栏导览|本专栏导览]]，可以先看一眼整体篇目安排，再回到这里往下读。

## fd 背后的四级对象：socket 如何被伪装成文件

要把网络连接伪装成一个文件，Linux 需要在不破坏 VFS 通用抽象的前提下，把「文件」这个身份接到一套完全不同的网络实现上，而这条路从 1983 年的 4.2BSD 就铺好了。

4.2BSD 在 1983 年发布的 socket API 把网络端点纳入了 Unix「一切皆文件」的传统，`read()`、`write()`、`close()` 从此可以作用于网络连接，随后 POSIX.1g 在 2000 年前后把这套接口标准化，Linux 从实现之初就继承了它，而这套命名与调用约定后来被几乎所有操作系统沿用，Windows 的 Winsock 也兼容它，接口稳定成了网络编程最大的一笔遗产。

统一抽象带来的收益很具体，`select()`、`poll()`、`epoll` 能同时监听磁盘文件、管道与 TCP 连接，靠的就是它们等待的对象都是 fd 及其背后的 `struct file`；而 Unix Domain Socket 的 `SCM_RIGHTS` 能把一个 socket fd 转交给另一个进程，也是因为 fd 背后的对象带引用计数、可以被安全共享，只要对象是 fd，应用就可以把它塞进任何一个多路复用器，这种可组合性正是事件驱动服务器的基础。

先看 `socket()` 这个调用在内核里到底创建了什么：系统调用入口先按地址族在 `net_families[]` 里查到 IPv4 的创建函数 `inet_create()`，再由它按类型与协议选中 TCP 对应的 `struct proto`，分配一个 `struct sock`。

`socket()` 的第三个参数经常写成 0，表示采用该类型的默认协议：`SOCK_STREAM` 对应 TCP，`SOCK_DGRAM` 对应 UDP，而 `SOCK_CLOEXEC` 与 `SOCK_NONBLOCK` 这些标志可以按位或进 `type`，内核在创建文件描述符时就一次性把它们设好，省掉后续再调用 `fcntl()` 的开销。

直到这一步完成，VFS 才分配 `struct file` 并把 fd 装进进程的文件描述符表。

```c
/* 简化自 net/socket.c 与 net/ipv4/af_inet.c 的创建链路 */
SYSCALL_DEFINE3(socket, int, family, int, type, int, protocol)
{
    return __sys_socket(family, type, protocol);
}
/* __sys_socket -> sock_create
 *   -> net_families[PF_INET]->create() = inet_create()
 *   -> sk_alloc(net, PF_INET, GFP_KERNEL, answer_prot, ...)
 *   -> sock_init_data(sock, sk)
 *   -> sock_map_fd() -> sock_alloc_file() -> fd_install()
 */
```

这段注释里最关键的一步是 `answer_prot` 参数：对 `SOCK_STREAM` 来说它指向 `tcp_prot`，而 `sk_alloc()` 会从这个协议专属的 slab 缓存里分配对象，因此百万级连接的分配与释放仍然是常数级开销。`sock_init_data()` 会把几个默认回调装好，其中 `sk_data_ready` 指向 `sock_def_readable`，`sk_write_space` 指向 `sock_def_write_space`，后面讲的阻塞唤醒与 epoll 回调都从这两个函数出发。

这些对象在内存里通过指针串成一条链，每一级负责的事情完全不同，可以简化成下面这样一段结构骨架。

```c
/* 简化示意：fd -> file -> socket -> sock 的四级对象链 */
struct file {
    const struct file_operations *f_op;  /* socket 场景为 socket_file_ops */
    void *private_data;                  /* 指向 struct socket */
};

struct socket {
    socket_state state;                  /* SS_CONNECTED / SS_UNCONNECTED 等 */
    struct sock *sk;                     /* 指向网络子系统的真身 */
    const struct proto_ops *ops;         /* AF_INET 流式为 inet_stream_ops */
};

struct sock {
    struct sock_common __sk_common;      /* 四元组、状态与引用计数 */
    struct sk_buff_head sk_receive_queue;
    struct sk_buff_head sk_write_queue;
    struct socket_wq *sk_wq;             /* 等待队列所在 */
    unsigned int sk_sndbuf, sk_rcvbuf;
    /* sk_wmem_alloc 与 sk_rmem_alloc 记录已占用的发送与接收内存 */
    void (*sk_data_ready)(struct sock *sk);
    void (*sk_write_space)(struct sock *sk);
    /* TCP 的其余状态：拥塞窗口、重传队列、定时器…… */
};
```

第一级 fd 只是进程文件描述符表里的一个整数下标，第二级 `struct file` 是 VFS 的通用文件对象，第三级 `struct socket` 是 BSD 语义层，第四级 `struct sock` 才是网络子系统真正的主角，这种分层把协议族的切换挡在了 `struct socket` 这一层，把 `AF_INET` 换成 `AF_UNIX`，上层 VFS 与 fd 的用法可以完全不变。

`struct sock` 上挂着的是一组队列与回调：`sk_receive_queue` 与 `sk_write_queue` 分别装着已收到和待发送的 `sk_buff`，`sk_wq` 指向等待队列，`sk_data_ready` 与 `sk_write_space` 则是数据到达和发送缓冲区腾出时的唤醒钩子，而两个队列的大小由 `sk_sndbuf` 与 `sk_rcvbuf` 约束，后面会看到它们如何决定 `send()` 是阻塞还是返回 `EAGAIN`。

`struct tcp_sock` 在内存布局上层层内嵌了 `inet_connection_sock`、`inet_sock` 与 `struct sock`，所以一个 TCP 连接的全部状态都收拢在同一块对象里，四元组、状态机、拥塞窗口、重传队列与收发缓冲区都在这里。

把这条链画出来，就能看清 VFS 与网络子系统的分工边界。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    FD["fd：进程 fd 表中的下标"] --> FILE["struct file<br/>f_op = socket_file_ops"]
    FILE -->|"private_data"| SOCKET["struct socket<br/>ops = inet_stream_ops"]
    SOCKET -->|"sk"| SOCK["struct sock / tcp_sock<br/>四元组、状态机与收发队列"]
    SOCK -->|"sk_prot"| PROT["struct proto：tcp_prot<br/>tcp_sendmsg / tcp_recvmsg"]
    SOCK -.->|"sk_wq 与 sk_data_ready"| WAIT["等待队列与唤醒回调"]

    classDef vfs fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef net fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class FD,FILE,SOCKET vfs
    class SOCK,PROT,WAIT net
```

如上图所示，上两层属于进程与 VFS，下两层属于网络子系统，四级对象通过指针串在一起，任何一级的职责都清晰可分。

在 `struct socket` 上挂着的 `inet_stream_ops` 是所有流式 socket 的公共门面，而 `struct sock` 指向的 `tcp_prot` 才装着 TCP 的真正实现，所以一次 `send()` 要经过 VFS 文件操作、socket 门面与协议实现这三次跳转，同样一个 `sendmsg` 动作经过门面时只做通用检查与地址族分发，真正决定分段、窗口与重传的代码在 `tcp_sendmsg` 里，UDP 的实现则完全没有发送队列。

**VFS 只是把网络连接伪装成文件，协议语义全部由 `struct sock` 承载。**

这几张操作表在源码里长得很直白，VFS 只会盯着 `socket_file_ops` 调用，根本不知道底下是 TCP 还是 UDP，同样的方法也出现在 `poll` 与 `ioctl` 上，`sock_poll()` 把就绪判断交给协议的 `poll` 回调，`sock_ioctl()` 则按命令号把控制面请求分给网络子系统。

```c
/* net/socket.c：VFS 看到的文件操作表 */
static const struct file_operations socket_file_ops = {
    .read_iter  = sock_read_iter,
    .write_iter = sock_write_iter,
    .poll       = sock_poll,
    .unlocked_ioctl = sock_ioctl,
    .release    = sock_close,
    /* ... */
};
```

`sock_read_iter()` 与 `sock_write_iter()` 会调用 `sock_sendmsg()` 或 `sock_recvmsg()`，再由 `struct socket` 的 `ops` 转到 `inet_stream_ops`，最后由 `struct sock` 的 `sk_prot` 转到 `tcp_prot`，这是一条严格的两级分派链。

把 socket 当普通文件用会遇到几个明确的边界：文件有可以随机定位的偏移量，而 TCP 是只有顺序的字节流，对 socket 调用 `lseek()` 会返回 `ESPIPE`；文件内容安稳地躺在页缓存里所以可以 `mmap()`，而网络数据来去匆匆，socket 不支持映射。

`ioctl()` 在 socket 上则反向膨胀成一整套网络控制命令，从查询接口地址到操作网卡特性都走这条通道，一路可以通到驱动，这也是 `ip`、`ethtool` 这些工具底层的共同入口，这些差异决定了 socket 复用 VFS 的方式是「外观复用、语义定做」，而不是把网络硬塞进文件模型。

fd 的分配规则也值得知道：内核总是取当前最小的可用编号，进程能持有的上限由 `RLIMIT_NOFILE` 约束，容器里还会叠加 cgroup 与 systemd 的限制，而 `RLIMIT_NOFILE` 在 systemd 服务里通常由 `LimitNOFILE` 指定，排查连接数上限时要把这几层都看一遍。

这条规则解释了一类隐蔽事故：某个 fd 泄漏之后，后来的连接复用了它的编号，一旦泄漏的 fd 被意外关闭，正在服务的连接就会毫无征兆地断掉，排查时 `/proc/<pid>/fd` 下的编号连续性是第一手证据。

谈到生命周期，`close()` 与 `shutdown()` 的语义差异值得单独说明：`close()` 只是减掉当前进程持有的引用，引用计数归零才触发四次挥手；`shutdown(SHUT_WR)` 则立即声明发送方向结束、发出 FIN，同时保留接收方向继续读取的能力。

多进程共享同一个监听或连接 fd 时，子进程退出调用 `close()` 并不会关闭整条连接，想真正结束发送方向必须用 `shutdown()`；另外，`close()` 时若接收缓冲区里还有未读数据，内核会直接发 RST 而不是 FIN，这一点在排查对端「莫名收到连接重置」时经常被忽略。

回到服务端的准备动作，`bind()` 把地址与端口钉在 socket 上，冲突判定由端口哈希表完成，`SO_REUSEADDR` 允许绑定处于 `TIME_WAIT` 的地址端口，而允许多个 socket 平等监听同一端口的是 Linux 3.9 引入的 `SO_REUSEPORT`，两者语义不能混用。

**`SO_REUSEADDR` 解决的是 `TIME_WAIT` 复用，`SO_REUSEPORT` 解决的是同端口多监听。**

`listen()` 把状态置为 `TCP_LISTEN` 并准备两条队列：半连接队列存放已收到 SYN、处于 `SYN_RCVD` 的 `request_sock`，全连接队列存放三次握手完成、等待 `accept()` 取走的连接，后者的上限是 `min(backlog, net.core.somaxconn)`，而 Linux 5.4 起 `somaxconn` 的默认值已经从 128 提高到 4096，`TCP_DEFER_ACCEPT` 会改变连接进入全连接队列的时机，把连接交给 `accept()` 的时间推迟到收到首个数据包，`TCP_FASTOPEN` 则允许在 SYN 里携带数据、省掉一次握手往返。

你可以用 `ss -lnt` 观察监听 socket 的两条队列：`Recv-Q` 是当前已完成握手但还没被取走的连接数，`Send-Q` 是队列上限，一旦 `Recv-Q` 长期贴着 `Send-Q`，就说明应用 accept 的速度跟不上握手完成的速度。

```bash
$ ss -lnt sport = :8080
State   Recv-Q  Send-Q  Local Address:Port  Peer Address:Port
LISTEN  3       128     0.0.0.0:8080        0.0.0.0:*
```

上面输出里 `Recv-Q` 为 3，表示全连接队列里正躺着三个等待 `accept()` 的连接，`Send-Q` 为 128 则对应这个监听 socket 的队列上限。

队列满之后，新完成握手的第三个 ACK 往往被内核丢弃、依赖客户端重传，或者由 `tcp_abort_on_overflow` 决定直接回 RST，这个行为对应用完全透明，因此队列堆积常常只在客户端侧表现为间歇性的建连超时，而很多老镜像与应用仍显式配置了更小的 backlog，判断队列容量时要看 `ss -lnt` 的 `Send-Q` 而不是只看代码里的 `listen(fd, N)`。

半连接队列则暴露在 SYN Flood 之下，内核用 `tcp_syncookies` 在队列溢出时把连接参数编码进 SYN+ACK 的序号里，用计算换内存，代价是无法协商全部 TCP 选项，因此通常只在溢出时启用，而 `net.ipv4.tcp_max_syn_backlog` 控制半连接队列上限，`net.ipv4.tcp_synack_retries` 控制 SYN+ACK 重传次数，这几个参数需要和 `somaxconn` 一起看，而不是孤立地调大某一个。

建连的客户端一侧也有确定的边界：阻塞 `connect()` 在收到 SYN+ACK 后返回，SYN 没有回应时按指数退避重试，`net.ipv4.tcp_syn_retries` 默认为 6，累计约 127 秒才会报 `ETIMEDOUT`；非阻塞 `connect()` 立即返回 `EINPROGRESS`，随后要在 epoll 中等待可写事件，再用 `getsockopt(SO_ERROR)` 取最终结果，这套流程被 Go 的 netpoller 与 Java NIO 等运行时封装成了看似同步的 API，但底下的 `EINPROGRESS` 与 `SO_ERROR` 一步都不会少。

`accept()` 从全连接队列里取出一个已经完成握手的 `struct sock`，把它包装成新的 `struct socket` 与 `struct file` 并分配一个新的 fd，所以监听 fd 与连接 fd 是两个独立的对象，前者只负责接收新连接，后者才承载数据收发。

关于 `struct sock` 里缓冲区的完整字段与自动调优逻辑，我在 [[Linux/网络协议栈与套接字/03 Socket 内核深度解析——struct sock、接收缓冲区与发送缓冲区|Socket 内核深度解析]] 里会逐项拆开，这里先记住对象链的形状就够了。

## 发送路径：从用户缓冲区到 sk_buff，再到描述符环

讲清了对象链，我们沿着 `send()` 往下走一层。数据进入内核之后的第一站是 `tcp_sendmsg`，它既要完成从用户缓冲区到内核缓冲区的拷贝，也要在发送缓冲区不足时决定是睡眠等待还是返回 `EAGAIN`，而在 TCP 里这次拷贝还伴随着一次语义承诺：字节一旦拷进发送队列，TCP 就会为它分配序号，并在重传队列里保留副本，直到收到对端确认。

`send()` 的返回值语义是这条路径上最容易被误解的地方：它返回的是已经拷贝进内核发送缓冲区的字节数，只承诺内核接管了这段数据，并不代表 TCP 已经把它发出，更不代表对端应用已经读到；而对端已经关闭连接时继续 `send()`，第一次调用可能仍然成功，直到对端回 RST 才会在下一次调用触发 `SIGPIPE` 或 `EPIPE`。

写入方向还有一条信号边界：`SIGPIPE` 的默认动作是终止进程，服务端通常要么显式忽略这个信号并在写调用上处理 `EPIPE`，要么在每次发送时带上 `MSG_NOSIGNAL`，让内核只返回错误而不是杀掉进程。

**`send()` 返回只代表数据进入了内核发送缓冲区，不代表对端收到。**

`tcp_sendmsg` 的主干可以在源码里压缩成一段循环，它做的三件事分别是检查预算、拷入数据与决定何时推送。

```c
/* 大幅简化自 net/ipv4/tcp.c 的 tcp_sendmsg_locked() */
int tcp_sendmsg_locked(struct sock *sk, struct msghdr *msg, size_t size)
{
    while (copied < size) {
        /* 1. 发送缓冲区不足：非阻塞立即返回，阻塞则睡在 sk_wq 上 */
        if (!sk_stream_memory_free(sk)) {
            if (flags & MSG_DONTWAIT)
                return copied ? copied : -EAGAIN;
            err = sk_stream_wait_memory(sk, &timeo);
            if (err) break;
        }
        /* 2. 取发送队列尾部的 skb，或从 tcp_prot 的 slab 分配新 skb */
        skb = tcp_write_queue_tail(sk);
        if (!skb || !tcp_skb_can_collapse_to(skb))
            skb = sk_stream_alloc_skb(sk, 0, sk->sk_allocation, true);
        /* 3. 把用户数据拷进 skb，按 truesize 记账到 sk_wmem_alloc */
        copy = min(size - copied, skb_availroom(skb));
        skb_add_data_nocache(sk, skb, &msg->msg_iter, copy);
        copied += copy;
        /* 4. 推进 write_seq，按窗口、Nagle 与 MSS 决定是否发出 */
        tcp_push(sk, flags, mss_now, tp->nonagle, size_goal);
    }
    return copied;
}
```

这段简化代码省略了锁、错误处理与多 skb 合并，但保留了三个关键动作：先用 `sk_wmem_alloc` 判断发送缓冲区的空间，再从协议 slab 里取 `skb` 并把用户数据拷进它的线性区，最后推进序号并按窗口与 Nagle 算法决定是否调用 `tcp_push()`。

阻塞 socket 在缓冲区满时会睡在 `sk_wq` 上等待 `sk_write_space` 唤醒，非阻塞 socket 则在无空间时直接返回 `-1` 并置 `errno` 为 `EAGAIN`，若只拷进去一部分数据就返回部分字节数，而阻塞等待并不是一次性睡到所有数据拷完，内核每次只拷入缓冲区剩余能放下的部分，醒来后循环继续。

发送缓冲区的记账口径也需要澄清：内核按 `skb->truesize` 而不是有效载荷计量占用，`truesize` 包含 `struct sk_buff` 本身、数据缓冲区头部以及页分片的真实开销，因此大量小包写入时，账面空间会比应用直觉更快耗尽，而 `tcp_wmem` 的三元组分别是最小值、默认值与最大值，实际发送缓冲区会随连接的内存压力在区间内自动伸缩。

> [!note]
> 在 Linux 上，`EAGAIN` 与 `EWOULDBLOCK` 的值相同，都是 11；`EINTR` 则表示等待过程中被信号打断，调用方通常需要按剩余长度重试。

数据装进 `sk_buff` 之后，往下各层都只需要在这块缓冲区上移动指针，不必再拷贝载荷，这就是 `sk_buff` 设计的核心，而 `skb->cb` 那 48 字节控制块则供各层临时存放私有状态，它随 `skb` 一起往下走，不会破坏载荷。

```c
/* include/linux/skbuff.h，节选 */
struct sk_buff {
    struct sk_buff *next, *prev;   /* 挂进各层的队列 */
    struct sock *sk;               /* 归属的 socket */
    struct net_device *dev;        /* 收发的网络设备 */
    char cb[48];                   /* 每层协议私有的控制块 */
    unsigned int len, data_len;    /* 线性区长度与页分片长度 */
    unsigned int truesize;         /* 内存记账用的真实开销 */
    unsigned char *head, *data;    /* 缓冲区起点与当前协议头位置 */
    sk_buff_data_t tail, end;
    /* ... */
};
/* 缓冲区末尾的 skb_shared_info 保存 nr_frags、frags[]、gso_size 与 dataref */
```

`head` 指向整块缓冲区的起点，`data` 指向当前协议头的位置，每穿过一层就用 `skb_push()` 在前面加一段头部并前移 `data`，这就是各层能各加各的头部却不需要搬动载荷的原因。

`sk_buff` 还有一个容易被忽略的能力：同一个数据缓冲区可以被 `skb_clone()` 复制出多个头部副本，用于多播或抓包旁路，而写时复制由 `pskb_expand_head()` 在真正修改前补一份私有缓冲区，这种头部与数据分离的设计让内核能在不多拷贝载荷的前提下把同一个包交给多个消费者。

缓冲区末尾的 `skb_shared_info` 里保存着页分片数组 `frags[]`、GSO 参数与引用计数，后面讲零拷贝时会看到，正是这个数组让页缓存里的页面可以直接挂进 `skb`。另外，各层在加头部时都依赖事先预留的 headroom，这也是 `skb_reserve()` 与 `MAX_HEADER` 这些常量存在的原因。

**`sk_buff` 让各层只移动指针加头部，而不必重复拷贝载荷。**

TCP 层在 `tcp_transmit_skb()` 里构造 TCP 头并填好序号、确认号、窗口与校验和占位，随后通过 `icsk_af_ops->queue_xmit` 把包交给 IP 层的 `ip_queue_xmit()`，而 `tcp_push()` 还要考虑拥塞窗口、接收窗口与 Nagle 算法，条件满足时才调用 `tcp_write_xmit()` 把发送队列里的 `skb` 逐个交出去。

IP 层要做两件事：按目的地址查 FIB 决定从哪块网卡出去、下一跳是谁，再填好 IP 头与 TTL，如果包长超过路径 MTU 且没有启用 GSO，还要在这里分片。

IP 层的路由查找经历过一次重要的架构变化：早期的 Linux 维护一张基于哈希的路由缓存，但缓存的键可以被伪造源地址的流量撑爆，内核在 3.6 之后移除了路由缓存，改为每次直接查 FIB 表并借助最长前缀匹配的字典树保持效率，`ip route get` 看到的正是这套查询结果。

TCP 在握手时会通过 MSS 选项通告自己愿意接收的最大段长，路径 MTU 则由 ICMP 需要分片报文与 PMTU 探测更新，发送端一旦发现路径变小就会调整 `mss_cache`，否则大包会在中途被丢弃并触发反复重传。

下一跳的 MAC 地址由邻居子系统补齐：命中邻居表就直接填以太网头，未命中则把待发的 `skb` 挂进邻居项的 `arp_queue` 并发出 ARP 请求，等应答回来再统一发送，`ip neigh show` 看到的就是这张表。

若 ARP 始终没有回应，队列里的包最终超时丢弃，这就是「能 ping 通网关却偶发发不出包」一类故障常见的病灶。

邻居项本身有缓存过期时间，`base_reachable_time_ms` 到期后会重新探测，哈希表容量由 `gc_thresh1`、`gc_thresh2`、`gc_thresh3` 控制，表满时新的解析请求会被丢弃，排查大流量下的偶发丢包时 `ip neigh show nud failed` 往往能提供线索。

包离开协议栈前的最后一站是 qdisc：`__dev_queue_xmit()` 按发送队列选择规则把 `skb` 交给网卡对应的排队规则，再由 `__qdisc_run()` 取出发往驱动，现代发行版常见的默认值是 `fq_codel`，老一些的配置里还能看到 `pfifo_fast`。

```bash
$ tc qdisc show dev eth0
qdisc fq_codel 0: root refcnt 2 limit 10240p flows 1024 quantum 1514 target 5ms interval 100ms memory_limit 32Mb ecn
```

上面这行输出说明 `eth0` 的出方向挂着一个 `fq_codel` 队列，它的目标是在多个流之间公平排队并尽量压低缓冲膨胀，队列满时新到的包在这里被丢弃，其中 `limit 10240p` 表示队列最多容纳 10240 个包，`ecn` 表示支持显式拥塞通知，队列长度与流控参数都可以用 `tc qdisc change` 调整。

需要明确的是，qdisc 只存在于发送路径上，所以 `tc` 在出方向限速立竿见影，在入方向只能靠丢弃来模拟，这个位置差异是理解流量控制的第一前提，入方向如果要限速，通常要在 `ifb` 虚拟设备上挂 ingress qdisc，再用 `tc filter` 把入向流量重定向过去排队。

真正把数据交给硬件的是网卡驱动的 `ndo_start_xmit()` 回调：驱动为 `skb` 数据区调用 `dma_map_single()` 或 `dma_map_page()` 拿到 DMA 地址，把这个地址与长度写进发送描述符环的空闲槽位，再更新环的写指针并敲响 doorbell 寄存器，而映射之前驱动还要确保 `skb` 的载荷满足设备的 DMA 对齐要求，页分片数超过网卡 scatter-gather 上限时会触发线性化拷贝。

网卡的 DMA 引擎随后按描述符里的地址直接从内存读出数据、组装成帧发上链路，整个过程不占用 CPU 的拷贝带宽。

描述符环里的一个槽位可以用一段简化的结构体表示，它的字段与驱动写环的次序一一对应。

```c
/* 简化示意：驱动与网卡共享的发送描述符 */
struct tx_desc {
    __le64 buffer_addr;   /* skb 数据区的 DMA 地址 */
    __le16 length;        /* 本段数据长度 */
    __u8   cso;           /* 校验和卸载参数 */
    __u8   cmd_type;      /* EOP、IFCS、TSO 等标志 */
    __le32 status;        /* DD 位置 1 表示网卡已处理 */
};
```

环满时驱动会调用 `netif_stop_queue()` 暂停队列，上层的 `skb` 就堆在 qdisc 里等待，直到发送完成中断在 NAPI 的清理函数里释放了 `skb` 并调用 `netif_wake_queue()` 才恢复，这就是硬件反压一路传到应用 `send()` 的路径，而队列满首先表现为排队延迟而不是丢包。

**硬件队列的反压会沿着 qdisc 一路传回应用的 `send()`。**

为了不让 CPU 逐字节算校验和、逐段切分大包，网卡还承担了两类卸载工作：校验和卸载让 CPU 只标记「未计算」，由网卡在发送前算完；TSO 与 GSO 允许协议栈把超过 MSS 的大块数据放进一个 `skb`，直到驱动交给网卡时才按 `skb_shinfo(skb)->gso_size` 切分成线速所需的段，两者的区别只在切分位置，GSO 由软件在进入驱动前切分，TSO 由网卡硬件切分，关闭 TSO 后协议栈会自动回退到 GSO。

```bash
$ ethtool -k eth0 | grep -E 'tcp-segmentation-offload|generic-segmentation-offload|tx-checksumming'
tcp-segmentation-offload: on
generic-segmentation-offload: on
tx-checksumming: on
```

这几项显示为 `on`，意味着大包切分与发送校验和的计算都交给了网卡硬件，协议栈只负责在 `skb` 上打好标记，这也是现代服务器能在 10 Gbps 以上线速下把 CPU 留给业务的直接原因。

把所有环节合起来看，发送路径上 CPU 只做了一次真正意义上的数据拷贝，其余工作都是在做元数据的交接与硬件的准备工作。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    UBUF["用户缓冲区 buf"] -->|"copy_from_iter 一次 CPU 拷贝"| SKB["skb 线性区<br/>head / data / tail / end"]
    SKB --> FRAG["skb_shared_info<br/>frags 页分片与 GSO 参数"]
    FRAG --> QD["qdisc 排队"]
    QD --> DESC["驱动 TX 描述符环"]
    DESC -->|"doorbell 寄存器"| DMA["网卡 DMA 读内存组帧"]
    DMA --> WIRE["物理链路"]
    DMA -.->|"发送完成中断"| CLEAN["NAPI 清理 ring 并释放 skb"]

    classDef cpu fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef dev fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    class UBUF,SKB,FRAG,QD,DESC cpu
    class DMA,WIRE,CLEAN dev
```

如上图所示，数据从用户缓冲区进入内核之后，剩下的旅程是 `skb` 指针在各层之间传递，直到网卡通过 DMA 把它读走。

回环设备是一个例外：`lo` 没有真正的 DMA，它的 `ndo_start_xmit` 直接把 `skb` 交回接收路径，所以本机通信省掉了硬件排队与总线传输，但协议栈的逐层处理一样不少。

UDP 的发送路径没有 TCP 那样的重传队列，`udp_sendmsg()` 构造好 `skb` 后交给 IP 层，`send()` 返回时同样只是把数据交给了内核，缓冲区满时同样会阻塞或返回 `EAGAIN`，只是不存在按序保留副本等待确认的机制。

如果把这段发送路径的细节再展开，`sk_buff` 的内存布局、GSO 与多队列的交互，以及 `ndo_start_xmit` 的完整实现都在 [[Linux/网络协议栈与套接字/02 TCP、IP 协议栈内核实现——sk_buff、协议层与连接状态机|协议栈内核实现]] 与后续的收发路径篇里，这里先把主干记住。

## 接收路径：NAPI、软中断与唤醒的分岔

接收路径的起点在驱动初始化时就已经铺好：驱动预先在内存里分配好一批接收缓冲区并把它们的 DMA 地址填进 RX 描述符环，网卡收到帧后直接通过 DMA 写进这些缓冲区，再回写描述符状态并触发中断，而这些缓冲区通常以页为单位预先分配，驱动用 `build_skb()` 在页上包裹 `skb`，让一页内存可以容纳多个小包。

硬中断处理函数做的事情很少：确认中断、暂时关闭该队列的中断，然后调用 `napi_schedule()` 把 NAPI 实例挂进软中断的待处理列表，真正的协议栈处理留给 `NET_RX_SOFTIRQ`，它之所以要尽量短，是因为硬中断会屏蔽同一条中断线，期间到达的包只能靠网卡的环形缓冲接住。

多队列网卡让每个 CPU 都可以拥有自己的 RX 与 TX 描述符环，内核通过 RSS 哈希把同一个流的包稳定地送到同一个队列，再用 `/proc/interrupts` 里各队列的中断计数判断负载是否均衡，中断亲和性设置不当会让所有软中断挤在一个核上。

软中断在 `net_rx_action()` 里轮询 NAPI，每次轮询受 `net.core.netdev_budget` 与 `netdev_budget_usecs` 的限制，驱动在 `poll` 回调里为收到的帧构建 `skb`，交给 GRO 把同一流的多个段合并成更大的 `skb`，再调用 `netif_receive_skb()` 送回协议栈，其中 `netdev_budget` 默认是 300 个包，一次软中断超过预算就会把剩余工作交给 `ksoftirqd` 并记一次 `time_squeeze`。

协议栈沿着 `ip_rcv()`、`ip_local_deliver()`、`tcp_v4_rcv()` 一路向上，TCP 按四元组在 `tcp_hashinfo` 里找到归属的 `struct sock`，在 `tcp_rcv_established()` 里完成校验、序号检查与乱序队列维护，而 `tcp_v4_rcv()` 查不到归属 socket 时会直接回 RST，监听 socket 与已建立连接走的是不同的状态处理分支。

只有序号正好接上读点的数据才会被放进 `sk_receive_queue`，超前到达的段暂存在乱序队列里并触发重复 ACK，若对端支持 SACK，重传只需要补上缺口，而乱序队列同样消耗接收缓冲区额度，极端乱序下虽然窗口还开着，可用空间却被暂存段占满。

数据放进接收队列后，TCP 调用 `sk->sk_data_ready(sk)`，默认实现是 `sock_def_readable()`，它遍历 `sk_wq` 上的等待队列，把所有等待这个 socket 的进程和回调唤醒。

如果应用还没有调用 `recv()`，数据就安静地留在 `sk_receive_queue` 里，接收缓冲区的剩余空间同时决定了 TCP 窗口的大小，窗口用尽时发送方会被迫停住，这就是 TCP 的流量控制如何反压到发送端的 `send()` 上，而 `tcp_rmem` 的三个值分别是最小值、默认值与最大值，接收窗口会随应用读取速度自动调整。

`recv()` 的内核路径是 `sock_recvmsg()`、`inet_recvmsg()` 与 `tcp_recvmsg()`，它从接收队列里的 `skb` 把数据拷贝到用户缓冲区，拷贝完成后释放 `skb`，只有在队列为空且没有设置非阻塞时才进入等待。

```c
/* 简化自 net/ipv4/tcp.c 的 tcp_recvmsg_locked() */
while (copied < len) {
    skb = skb_peek(&sk->sk_receive_queue);
    if (!skb) {
        if (copied)
            break;
        if (flags & MSG_DONTWAIT)
            return -EAGAIN;
        if (sk->sk_shutdown & RCV_SHUTDOWN)
            break;                              /* 对端已发 FIN */
        sk_wait_data(sk, &timeo, last);         /* 睡在 sk_wq 等待队列 */
        continue;
    }
    used = min_t(size_t, skb->len - offset, len - copied);
    copied += copy_to_iter(skb->data + offset, used, &msg->msg_iter);
    /* 没有 MSG_PEEK 时，拷完就释放这个 skb */
}
return copied;
```

这段循环里最关键的是 `sk_wait_data()` 这一行：它把当前进程挂进 `sk_wq` 的等待队列并发起调度，直到 `sock_def_readable()` 把它唤醒，醒来后循环重新检查 `sk_receive_queue`，而复制时 `skb` 可能被多个消费者共享，内核用引用计数与 `MSG_PEEK` 这类标志控制何时真正释放。

阻塞在 `recv()` 里的进程其实只是把自己的等待项挂到 `sk_wq->wait` 上，然后置为 `TASK_INTERRUPTIBLE` 让出 CPU。

数据到达时 `sock_def_readable()` 会把它唤回运行队列，进程醒来再检查一次队列，这个「检查—睡眠—再检查」的循环是内核等待逻辑的标准形态。

还有一条容易忽略的路径是 `sk_backlog`：当软中断收到的包发现 socket 正被进程持有，它不会干等，而是先把 `skb` 挂进 `sk_backlog` 队列，等进程释放锁时再补做处理，这个设计让收包软中断不会被用户态慢操作长时间阻塞。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    RX["网卡 DMA 写入 RX 描述符环"] --> IRQ["硬中断：确认并调度 NAPI"]
    IRQ --> SOFT["软中断 NET_RX_SOFTIRQ<br/>net_rx_action 轮询"]
    SOFT --> GRO["GRO 合并与协议栈逐层解析"]
    GRO --> RQ["skb 进入 sk_receive_queue"]
    RQ --> RDY["sk_data_ready 调用 sock_def_readable"]
    RDY --> WK["唤醒阻塞在 recv() 的进程"]
    RDY --> EP["触发 epoll 的 ep_poll_callback"]
    WK --> COPY["copy_to_user 把数据拷回用户态"]
    EP --> EPW["epoll_wait 返回就绪事件"]

    classDef hw fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef kern fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    class RX,IRQ hw
    class SOFT,GRO,RQ,RDY,WK,EP,COPY,EPW kern
```

如上图所示，`sk_data_ready` 是接收路径上的一个分岔口：它一边唤醒睡眠在 `recv()` 上的进程，一边触发挂在同一个等待队列上的 epoll 回调，而从数据到达网卡到进程被唤醒，中间没有任何一步需要应用参与。

**接收路径的关键，是数据到达的信号如何从硬件一路传播到进程的等待队列。**

`recv()` 的返回值有三条边界：大于 0 是实际拷贝的字节数，等于 0 表示对端已经 orderly 关闭且缓冲区已读空，小于 0 且 `errno` 为 `EAGAIN` 表示非阻塞模式下当前没有数据，而 `MSG_WAITALL` 会让 `recv()` 尽量填满用户缓冲区再返回，但它仍然可能因为信号、连接关闭或错误而提前返回。

把 0 当成错误码忽略、把 `EAGAIN` 当成致命错误，都是真实代码里出现频率很高的 bug；此外 TCP 是字节流协议，一次 `send()` 与一次 `recv()` 之间不存在消息边界，应用层要自己用长度前缀或分隔符来定帧，写定帧逻辑时可以把「读到的字节数随时可能小于期望」当成常态。

唤醒条件还受 `SO_RCVLOWAT` 影响，默认值为 1 字节，也就是说接收队列里只要有一字节数据就绪就会被唤醒；把这个值调高会让 `recv()` 等到更多数据才返回，可以换取更少的唤醒次数，代价是延迟变高，而 `tcp_poll()` 在判断 `EPOLLIN` 时同样会检查这个低水位。

设置 `SO_RCVBUF` 时还有一个内核约定需要知道：Linux 会把应用传入的值翻倍再作为缓冲区的实际上限，以便为 `sk_buff` 结构与元数据留出空间，而 `getsockopt(SO_RCVBUF)` 返回的是翻倍后的值，真正可用的载荷大约只有一半，这也是为什么用 `ss` 看到的 `rb` 数字往往比代码里设置的更大。

**epoll 没有另造通知机制，只是把回调挂到 socket 原有的等待队列上。**

关于 ready list、边缘触发与水平触发、`EPOLLONESHOT` 这些细节，我在 [[Linux/网络协议栈与套接字/04 epoll 深度解析——事件驱动 IO 的内核实现|epoll 深度解析]] 里展开，这里只需要记住它是把回调挂进等待队列这么一件事。

## 阻塞、非阻塞、同步与异步：等待发生在哪一层

讲到这里，进程与内核之间的等待关系可以正面拆开了，Unix 世界里常说的四种 IO 模型——阻塞 IO、非阻塞 IO、IO 多路复用与异步 IO——在 Stevens 的书里早就写得清楚，但把它们和内核里的等待队列对上号，才不容易混用，这四种形态其实是把等待、拷贝与通知这三个动作放在不同位置组合出来的结果。

先把两组词分开：阻塞与非阻塞描述的是「调用暂时完不成时怎么办」，阻塞调用会让进程睡眠，非阻塞调用立即返回 `EAGAIN`；同步与异步描述的是「数据拷贝与完成通知发生在什么时候」，同步调用返回时数据已经拷完，异步调用返回时只需等完成通知。

**阻塞与非阻塞说的是调用等不等，同步与异步说的是拷贝与通知何时完成。**

把四种模型放在一起对照，差异就落在返回值、拷贝时机与内核原语这几个维度上，把「谁在等待」「谁在拷贝」「什么时候通知」这三个问题分别问一遍，表格里的每一行就能对上号。

| 模型 | 调用返回时机 | 数据拷贝时机 | 内核原语 | 主要代价 |
| :--- | :--- | :--- | :--- | :--- |
| 阻塞 IO | 数据就绪且拷贝完成后返回 | 调用返回前 | `read()` 睡眠在 `sk_wq` | 每连接一个阻塞点，扩展性差 |
| 非阻塞 IO | 立刻返回，无数据时为 `EAGAIN` | 应用重试时拷贝 | `O_NONBLOCK` / `MSG_DONTWAIT` | 忙轮询耗 CPU，响应延迟不稳定 |
| IO 多路复用 | 至少一个 fd 就绪时返回 | 随后 `recv()` 同步拷贝 | `select()`、`poll()`、`epoll` | 仍需同步拷贝，就绪管理有开销 |
| 异步 IO | 提交后立刻返回，完成后通知 | 内核后台完成 | `io_uring`、POSIX AIO | 语义复杂，缓冲区生命周期约束多 |

这张表里最容易混淆的是 `epoll` 的位置：它把「等待多个 fd」从应用层的轮询搬进了内核，但它并不替应用完成数据拷贝，所以从同步异步的定义看它仍然是同步 IO，只是把等待复用化了，而同步 IO 要求请求进程等待数据拷贝完成，异步 IO 则由内核完成拷贝后再通知进程，这条界线比「是否阻塞」更本质。

`send()` 更能体现这两组概念的交错：它把数据从用户缓冲区拷进内核发送缓冲区，这个拷贝在调用返回前同步完成，而数据什么时候离开发送队列、什么时候被对端确认，完全由协议栈异步决定。

**`send()` 的数据拷贝是同步的，而数据在网络上传输是异步的。**

所以你在业务代码里看到的 `send()` 成功，只说明同步拷贝这一半完成了，签收与重传是内核在后台继续做的事。

非阻塞建连是这套机制最典型的应用，下面这段骨架代码值得逐行看一遍，调用返回 `EINPROGRESS` 不是失败，而是告诉应用把等待交给事件通知机制。

```c
int fd = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
int ret = connect(fd, (struct sockaddr *)&addr, sizeof(addr));
if (ret == -1 && errno == EINPROGRESS) {
    /* 握手在内核里继续，应用把 fd 注册到 epoll 并关注 EPOLLOUT */
    struct epoll_event ev = { .events = EPOLLOUT, .data.fd = fd };
    epoll_ctl(epfd, EPOLL_CTL_ADD, fd, &ev);
    /* epoll_wait 返回可写后，必须用 SO_ERROR 判断连接成败 */
    int err = 0;
    socklen_t len = sizeof(err);
    getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len);
    if (err != 0) { /* ECONNREFUSED、ETIMEDOUT 等错误在此出现 */ }
}
```

这段代码里有一个初学者常踩的坑：连接被对端拒绝并返回 RST 时，socket 同样会变成可写，`EPOLLOUT` 就绪并不等于连接成功，只有 `getsockopt(SO_ERROR)` 才给出最终裁决。

等待队列的机制在前文已经出现过，这里把它完整写一遍：`wait_queue_head_t` 上挂着一串等待项，每个等待项包含唤醒回调与私有数据，进程调用 `prepare_to_wait()` 挂上自己，再用 `schedule()` 让出 CPU，而等待项被唤醒时并不保证条件一定成立，所以内核的等待代码总是写成循环，醒来后重新判断队列、缓冲区或错误状态。

唤醒方调用 `wake_up_interruptible_sync_poll()` 遍历队列并执行回调，把对应的任务置回可运行状态，而 epoll 挂进去的等待项，回调就是 `ep_poll_callback()`，它在 socket 就绪时把对应的 `epitem` 加入就绪链表，其中 `sync` 后缀表示唤醒后不立刻抢占当前 CPU，而是让被唤醒的任务在稍后的调度点运行。

信号打断是等待循环的另一个常见出口：如果应用没有设置 `SA_RESTART`，`recv()` 在睡眠中被信号唤醒会返回 `EINTR`，此时数据可能还未到达，调用方需要重新进入循环，而不是把它当成连接错误。

`epoll_wait()` 本身只是把就绪链表里的事件取出来，真正的工作发生在数据到达时的那次回调里，如果应用正在 `epoll_wait()` 里睡眠，回调还会把它唤醒，所以回调执行与 `epoll_wait()` 返回之间只隔一次调度。

多个进程共享同一个监听 fd 时，水平触发的 epoll 可能把它们同时唤醒，Linux 4.5 引入的 `EPOLLEXCLUSIVE` 可以让内核只唤醒其中一个等待者，它解决的是惊群问题，而不改变连接由 `accept()` 取走的语义。

```bash
$ strace -e trace=epoll_wait,recvfrom ./nonblock-server
epoll_wait(3, [{EPOLLIN, {u32=5, u64=5}}], 1024, -1) = 1
recvfrom(5, "hello", 1024, MSG_DONTWAIT, NULL, NULL) = 5
recvfrom(5, 0x7ffd1c8, 1024, MSG_DONTWAIT, NULL, NULL) = -1 EAGAIN (Resource temporarily unavailable)
epoll_wait(3, [{EPOLLIN, {u32=5, u64=5}}], 1024, -1) = 1
```

上面这段输出把一次完整的「等待—读取—再次等待」串了起来：`recvfrom` 在读走 5 字节后立刻再读一次就会拿到 `EAGAIN`，说明水平触发模式下应用应当循环读到没有数据为止，这也解释了为什么非阻塞服务器必须重新回到 `epoll_wait()` 等待下一批数据。

> [!warning]
> 把 `EAGAIN` 当错误退出、把 `recv()` 返回 0 当异常，是一对高频 bug；前者说明「现在没有数据」，后者说明「对端已正常关闭」。

非阻塞编程最常见的错误是把 `EAGAIN` 当成致命错误，或者忘记在水平触发模式下把数据读到 `EAGAIN` 为止；前者会让程序在无数据时退出，后者会让 `epoll_wait()` 立刻返回同一个 fd，形成空转，而边缘触发与水平触发的差别只在通知策略，不在数据流本身。

边缘触发模式只在新数据到达时通知一次，应用必须循环读取直到 `EAGAIN`，否则残留的数据会永远留在接收队列里没人处理。

信号驱动 IO 与 `SO_SNDTIMEO`、`SO_RCVTIMEO` 是两条更小的分支：前者用 `O_ASYNC` 与 `F_SETOWN` 让内核在就绪时发 `SIGIO`，后者给阻塞等待加上超时，超时返回 `EAGAIN`；它们都不改变同步拷贝的本质，只是换了一种等待方式，而超时到点后 `recvfrom` 返回的 `EAGAIN` 与非阻塞模式下的返回值相同，应用需要靠上下文区分两种原因。

真正的异步 IO 在内核里的代表是 `io_uring`：应用把读写请求放进共享的提交队列，内核处理后把结果放进完成队列，应用不需要为每一次 `send()` 或 `recv()` 陷入内核，配合 `IORING_SETUP_SQPOLL` 时甚至可以由内核线程轮询提交队列。

需要明确的是，`io_uring` 仍然走完整的协议栈，它省掉的是系统调用与同步等待，不是协议处理本身，这一点和 XDP、DPDK 那种绕过内核的方案有本质区别，`io_uring` 优化的是应用与内核之间的接口形态，而 XDP、DPDK 改变的是数据从网卡进入内核的路径。

## 零拷贝与 DMA：省掉的拷贝与绕过的边界

前面反复提到「数据只拷贝一次」，那么这仅有的一次拷贝能不能也省掉？这就是零拷贝技术要回答的问题，而它的答案必须从 DMA 说起，先把拷贝拆成两种：CPU 按字节搬运的内存拷贝，以及设备通过 DMA 直接读写内存的搬运，零拷贝能省掉的只是前者。

传统的 `read()` 加 `write()` 转发一个文件要经过四次拷贝：磁盘到页缓存是一次 DMA，页缓存到用户缓冲区是一次 CPU 拷贝，用户缓冲区到 `skb` 是第二次 CPU 拷贝，`skb` 到网卡是第二次 DMA，另外还有四次用户态与内核态的切换，文件很大时两次 CPU 拷贝会吃满内存带宽。

如果文件已经在页缓存里，第一次 DMA 也省掉了，但两次 CPU 拷贝和四次切换仍在，这也是为什么 `sendfile()` 在静态文件服务里收益明显：文件本来就在页缓存里，只需要把页引用交给 socket。

```c
/* 传统路径：页缓存与网卡之间要经过用户缓冲区 */
ssize_t n = read(fd, buf, len);     /* 页缓存 -> 用户缓冲区，一次 CPU 拷贝 */
send(sock, buf, n, 0);              /* 用户缓冲区 -> skb，再一次 CPU 拷贝 */

/* 零拷贝路径：页缓存里的页引用直接挂进 skb 的分片数组 */
off_t off = 0;
sendfile(sock, fd, &off, len);
```

上面这段对比里，`sendfile()` 把 `in_fd` 指向的文件页直接挂进 socket 发送队列的 `skb` 分片数组，页缓存页面被引用而不是复制，网卡在有 scatter-gather 能力时可以直接通过 DMA 从这些页里取数据，CPU 拷贝次数降到零。

不过你也可以看到，`sendfile()` 的输入侧只有一个文件描述符与一个偏移量，它假定这段文件内容不需要用户态加工，这正是零拷贝成立的前提，如果发送前要做压缩、加密或者协议封装，数据就必须先进入用户态或内核密码学路径。

`sendfile()` 能否真正零拷贝还取决于源文件系统的实现，文件系统需要通过 `splice_read` 回调把页交给管道，再由管道送往 socket，日常使用的 ext4、XFS 都实现了这条路径，而一些特殊文件系统与虚拟文件可能并不支持，调用前要检查返回值而不是假设一定成功。

**零拷贝省掉的是 CPU 拷贝，不是 DMA；最后一跳始终由硬件完成。**

在 `sendfile()` 背后，内核实际复用了一条更通用的基础设施——`splice()`，它让数据在文件、管道与 socket 之间以页为单位移动，而 `skb` 用 `skb_fill_page_desc()` 把这些页挂进 `frags[]` 数组，并把页面引用计数加一。`splice()` 要求一端是管道，另一端可以是文件或 socket，只要页能在两端之间移动，这条零拷贝链路就成立。

页缓存的页在发送期间必须保持稳定，如果另一个进程同时写入这个文件，正在被 DMA 读取的页面内容就可能发生变化，所以对可变文件做 `sendfile()` 转发时，应用需要自己保证数据不被并发修改，页面引用并不能保护页面内容。

面向用户缓冲区的零拷贝接口是 `MSG_ZEROCOPY`：应用在 socket 上设置 `SO_ZEROCOPY` 之后，用带该标志的 `send()` 把用户页固定住并直接挂进 `skb`，内核在发送完成后通过错误队列返回一个 `SO_EE_ORIGIN_ZEROCOPY` 完成事件，应用收到通知之前不能修改或释放这些缓冲区。

```c
int one = 1;
setsockopt(fd, SOL_SOCKET, SO_ZEROCOPY, &one, sizeof(one));
ssize_t n = send(fd, buf, len, MSG_ZEROCOPY);
/* buf 在收到完成通知之前必须保持只读，不能被改写或释放 */
struct sock_extended_err ee;
recvmsg(fd, &msg, MSG_ERRQUEUE);   /* 从错误队列读取完成事件 */
```

这个接口在 Linux 4.14 引入，代价是页固定、引用计数与完成通知，所以它更适合大块写入，man 手册也建议在大块发送时再考虑使用，而错误队列里的完成事件会按发送顺序回传，应用可以据此批量释放或复用缓冲区，但错误队列本身也是有限的。

**零拷贝成立的前提是数据不需要在用户态被加工。**

回到 DMA 本身：驱动在把 `skb` 交给网卡前要做一次流式 DMA 映射，`dma_map_single()` 或 `dma_map_page()` 返回的不是虚拟地址，而是设备可用的 DMA 地址，若系统启用了 IOMMU，这个地址还要经过 IOMMU 的页表转换，映射期间内存页被设备占用，驱动必须在网卡确认发送完成后及时解除映射。

描述符里存的是这个 DMA 地址与长度，网卡通过它找到物理页并读出数据，发送完成后驱动再调用 `dma_unmap_*()` 解除映射，这个「映射—使用—解除」的周期就是 DMA API 的基本约束，而 DMA 映射还会检查缓冲区长度与设备寻址能力，32 位 DMA 设备在高地址内存上需要 bounce buffer 中转。

零拷贝并不是没有代价的开关：`sendfile()` 要求数据不需要经过用户态加工，一旦要加 TLS 加密、压缩或者按业务改写内容，数据就必须进入 CPU 处理的路径，零拷贝的收益立刻消失，它把 CPU 的拷贝成本换成了页管理、完成通知与缓冲区生命周期的约束。

`MSG_ZEROCOPY` 的页固定与完成通知在短连接或小包场景里可能比拷贝更贵，`splice()` 也受管道缓冲区大小约束，默认管道容量是 16 个页，写满就要等读端消费，而管道缓冲区大小可以在创建后通过 `fcntl(F_SETPIPE_SZ)` 调整，上限受 `/proc/sys/fs/pipe-max-size` 限制。

如果需要在一段大文件前面拼上一小段 HTTP 头，通常的做法是先 `write()` 头部再用 `sendfile()` 正文，或者打开 `TCP_CORK` 让内核把头部与正文合并成尽量少的段发送，否则头部会单独成为一个小包，而 `TCP_CORK` 最多会带来约 200 毫秒的延迟，需要在延迟与吞吐之间取舍。

把两条路径的数据流画在一起，拷贝次数的差异就很直观了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph TRAD["传统 read() 与 write()"]
        P1["页缓存页"] -->|"CPU 拷贝 1"| U1["用户缓冲区"]
        U1 -->|"CPU 拷贝 2"| S1["skb 数据区"]
        S1 -->|"DMA 读取"| N1["网卡"]
    end
    subgraph ZC["sendfile() 与 splice()"]
        P2["页缓存页"] -->|"页引用挂入 frags"| S2["skb 分片数组"]
        S2 -->|"DMA gather 读取"| N2["网卡"]
    end

    classDef page fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef cpu fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    class P1,P2,S1,S2 page
    class U1 cpu
```

如上图所示，传统路径里数据要在用户缓冲区里中转一次，而零拷贝路径只把页的引用交给 `skb`，让 DMA 直接去页缓存取数。

最后交代这幅地图的边界：XDP 在驱动收到帧之后、`skb` 分配之前提供了一个 eBPF 挂载点，程序可以直接决定丢弃、转发还是放行，它拿到的还是原始帧而不是 `skb`，因此只能访问二层到四层头部，无法直接调用依赖 socket 的内核设施，但正因为绕过了 `skb` 分配与协议栈逐层处理，它在 DDoS 清洗与负载均衡场景里能获得数量级上的收益。

AF_XDP 与 DPDK 更进一步，把网卡队列的控制权交给用户态程序，经典协议栈整个不参与，而 `io_uring` 依然走内核协议栈，只是把系统调用异步化了。

抓包工具 `tcpdump` 走的是 `AF_PACKET` 套接字，它在协议栈的接收路径上拿到一份 `skb` 的拷贝，所以它看到的是进入协议栈之后的流量，网卡硬件丢弃的包与 XDP 提前丢弃的包都不会出现在抓包结果里。

这些旁路方案适合极致性能场景，但对绝大多数业务系统来说，内核协议栈提供的连接管理、拥塞控制与安全机制仍然不可替代，而且旁路买回性能的代价是把协议栈原本替你处理的复杂性重新请回了应用层。

另一个副作用是，被 XDP 直接丢弃的包不会进入协议栈，常规抓包工具看不到它们，排障时需要意识到观测点已经换了层。

想观察这条路径上的参数，`ethtool -g eth0` 能看到 RX 与 TX 描述符环的大小，`ss -tin` 能看到每个连接的发送与接收队列占用、拥塞窗口与 RTT，而 `ethtool -g` 的预置最大值与当前值之间的差距，能提示高吞吐场景下是否有必要把环调大。

```bash
$ ethtool -g eth0
Ring parameters for eth0:
Pre-set maximums:
RX:             4096
TX:             4096
Current hardware settings:
RX:             1024
TX:             1024

$ ss -tin sport = :8080
State  Recv-Q  Send-Q  Local Address:Port  Peer Address:Port
ESTAB  0       0       10.0.0.2:8080       10.0.0.9:51234
	 skmem:(r0,rb2626560,t0,tb2626560,f4096,w0,o0,bl0,d0)
```

上面第一段输出里的 `Current hardware settings` 是当前生效的环大小，环太小会在高并发下触发丢包，太大则会增加排队延迟；第二段输出里的 `skmem` 一行把 `sk_rcvbuf`、`sk_sndbuf` 与已分配的接收发送内存摊开，配合 `Recv-Q` 与 `Send-Q` 就能判断瓶颈是在应用读取太慢还是发送缓冲区不足。

`/proc/net/softnet_stat` 的每一行对应一个 CPU，第二列 `dropped` 与第三列 `time_squeeze` 能告诉你软中断处理是否出现过丢包或预算耗尽，这类问题往往需要配合 `/proc/interrupts` 看中断是否集中到了单个核上，如果 `time_squeeze` 持续增长而 `dropped` 为零，说明软中断在主动让出 CPU 而不是丢包。

关于零拷贝接口的完整谱系与 `io_uring` 的注册缓冲区，我在 [[Linux/网络协议栈与套接字/05 零拷贝技术全景——sendfile、splice 与 DMA gather|零拷贝技术全景]] 里继续展开，而网络设备本身的抽象与队列特性可以对照 [[Linux/网络转发与虚拟网络/01 网络设备全景——netdev 抽象与你会遇到的设备类型|网络设备全景]] 一起看，把这两篇读完之后，你会对「数据在内核里怎么被搬动」有一条从 socket 到网卡的完整认识。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 网络 IO 从 `socket()` 到网卡 DMA 的完整路径、四级对象结构与等待机制。

我们从一个普通的 `send()` 出发，看到一次网络读写要经过 VFS、socket 层、TCP/IP 协议栈、qdisc 与网卡驱动，也理解了 fd、`struct file`、`struct socket`、`struct sock` 这四级对象各自承担的职责。

接着我们沿着发送路径走了一遍，从 `tcp_sendmsg` 把数据拷进 `sk_buff`、按 `truesize` 记账，到 IP 路由、邻居解析、qdisc 排队，再到驱动写描述符环、网卡 DMA 取数，并交代了校验和卸载与 TSO/GSO 如何把 CPU 的工作交给硬件。

在接收路径上，网卡先用 DMA 把帧写进接收环，NAPI 在软中断里完成 GRO 与协议栈上行，TCP 把数据放进 `sk_receive_queue` 后通过 `sk_data_ready` 唤醒等待的进程与 epoll。

然后我们把阻塞与非阻塞、同步与异步两组概念拆开，落到等待队列、`EAGAIN`、`SO_ERROR` 与 `io_uring` 上，最后讨论了 `sendfile()`、`splice()`、`MSG_ZEROCOPY` 与 DMA 映射之间的关系，以及 XDP、AF_XDP、DPDK 这些旁路方案绕过的边界。

**Socket API 与分层协议栈，本质上是用可预期的拷贝与分层开销，换取了应用对链路与协议的完全无知。**

理解了这条路径，你再看一个连接上的延迟与吞吐问题，就不会只盯着应用代码里的那行 `send()`，而会顺着缓冲、排队、中断与软中断逐段排查。

在下一篇文章中，我会顺着传输层继续往下，走进 [[Linux/网络协议栈与套接字/02 TCP、IP 协议栈内核实现——sk_buff、协议层与连接状态机|TCP、IP 协议栈内核实现]]，看一看 `sk_buff` 怎样在协议层之间流转，以及 TCP 的状态机如何在内核里推进。

## 参考资料

1. W. Richard Stevens, Bill Fenner, Andrew M. Rudoff, *UNIX Network Programming, Volume 1: The Sockets Networking API*, 3rd Edition, Addison-Wesley, 2004.
2. Marshall Kirk McKusick, Keith Bostic, Michael J. Karels, John S. Quarterman, *The Design and Implementation of the 4.3BSD UNIX Operating System*, Addison-Wesley, 1989.
3. Linux man-pages: `socket(7)`、`ip(7)`、`tcp(7)`、`send(2)`、`recv(2)`、`sendfile(2)`、`splice(2)`、`epoll(7)`、`io_uring(7): https://www.kernel.org/doc/man-pages/
4. Linux Kernel Documentation, *Networking*：`ip-sysctl.rst`、`scaling.rst`、`msg_zerocopy.rst`、`af_xdp.rst`: https://docs.kernel.org/networking/
5. Jonathan Corbet, *Zero-copy networking*, LWN.net, 2017: https://lwn.net/Articles/726917/
6. Jonathan Corbet, *Ringing in a new asynchronous I/O API*, LWN.net, 2019: https://lwn.net/Articles/776703/
7. Robert Love, *Linux Kernel Development*, 3rd Edition, Addison-Wesley, 2010.
8. Linux Kernel 源码：`net/socket.c`、`net/ipv4/tcp.c`、`net/ipv4/tcp_input.c`、`net/ipv4/ip_output.c`、`net/core/dev.c`、`include/linux/skbuff.h`: https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git
