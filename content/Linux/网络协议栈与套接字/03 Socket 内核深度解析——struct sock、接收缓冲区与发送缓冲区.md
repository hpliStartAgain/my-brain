---
title: "03 Socket 内核深度解析——struct sock、接收缓冲区与发送缓冲区"
date: 2026-12-21
tags: [Linux, 网络, 内核, 性能优化]
keywords: [struct sock, sock_common, inet_sock, tcp_sock, sk_rmem_alloc, sk_wmem_alloc, truesize, SO_RCVBUF, SO_SNDBUF, tcp_rmem, tcp_wmem, tcp_mem, autotuning, sk_data_ready, sk_write_space, 阻塞 IO, 非阻塞 IO]
aliases: [Socket 内核深度解析, struct sock 解析, 接收缓冲区与发送缓冲区, sk_rmem_alloc 与 sk_wmem_alloc]
---

# 03 Socket 内核深度解析——struct sock、接收缓冲区与发送缓冲区

**摘要：**

在上一篇文章中，我们沿着 TCP/IP 协议栈走完了报文从网卡到传输层的路径，也看清了连接状态、重传与定时器如何在内核里推进，而这一切状态最终都落在一个对象上，就是 `struct sock`。今天这篇文章把镜头对准这个对象本身，以及它与应用行为关系最紧密的两个部件：接收缓冲区与发送缓冲区。我们会先走完 fd、`struct file`、`struct socket` 到 `struct sock` 的对象链，再拆开 `sock_common`、`sock`、`inet_sock`、`inet_connection_sock` 与 `tcp_sock` 的嵌套层次，接着解释 `truesize` 记账、`sk_rmem_alloc` 与 `sk_wmem_alloc`、`sk_receive_queue` 与 `sk_write_queue` 的关系，以及 `SO_RCVBUF`、`SO_SNDBUF`、`tcp_rmem`、`tcp_wmem` 与 `tcp_mem` 如何共同决定额度，随后沿着接收与发送两条路径看溢出、拥塞、等待与唤醒发生在哪里，最后落到 `ss -tnm`、`/proc/net/sockstat` 与 `skmem` 的观测面。读完之后，你应当能够回答两个问题：一次阻塞的 `recv()` 到底睡在哪条队列上，以及一块缓冲区的大小为什么会同时影响吞吐、延迟与内存上限。读懂这些字段之后，你就能把 `ss` 输出里的一行数字还原成内核里正在发生的收发过程，也能判断一个看似简单的缓冲区参数究竟改动了哪一层。

## 从 fd 到 tcp_sock：四层对象与嵌套结构

上一篇文章讲连接状态时，我们反复提到 socket 的内存占用、发送队列与 `sk_rmem_alloc`，但一直没有正面打开承载这些字段的对象，今天先把 fd、`struct file`、`struct socket` 与 `struct sock` 的关系理顺，再沿着嵌套层次往下看协议状态是如何叠加的。

应用调用 `socket()` 时，内核先在 `net_families[]` 里按地址族找到 `inet_create()`，由它选中 `tcp_prot` 或 `udp_prot` 并分配一个 `struct sock`，然后由 `sock_alloc()` 分配 inode 与 `struct socket` 并初始化文件，最后 `sock_map_fd()` 把文件装进进程的文件描述符表，应用拿到的整数 fd 只是这张表的下标，这一点在 [[Linux/网络协议栈与套接字/01 网络 IO 的本质——从 socket() 到网卡 DMA|网络 IO 的本质]] 那一篇里已经走过一遍，这里只保留与对象结构相关的部分。

`read()`、`write()`、`recvmsg()` 进入内核后先按 fd 找到 `struct file`，再调用 `file->f_op->read_iter` 或 `write_iter`，socket 对应的文件操作是 `socket_file_ops`，它们把请求交给 `struct socket`，`struct socket` 再通过 `ops` 指向的 `proto_ops` 表进入 `inet_stream_ops`，最后由 `inet_recvmsg()` 或 `inet_sendmsg()` 调用 `sk->sk_prot->recvmsg` 与 `sendmsg`，也就是 `tcp_prot` 上的 `tcp_recvmsg()` 与 `tcp_sendmsg()`。

```c
/* 简化示意：fd -> file -> socket -> sock 的四级对象链 */
struct file {
    const struct file_operations *f_op;  /* socket 场景为 socket_file_ops */
    void *private_data;                  /* 指向 struct socket */
};
struct socket {
    short type;                          /* SOCK_STREAM 或 SOCK_DGRAM */
    unsigned long flags;
    struct file *file;
    struct sock *sk;                     /* 最终承载协议状态与队列 */
    const struct proto_ops *ops;         /* 协议族操作表 */
    struct socket_wq wq;                 /* 等待队列与异步通知 */
};
```

这段结构里可以看到，`struct file` 负责把 socket 伪装成文件，`struct socket` 负责保存类型、标志与协议族操作表，真正保存连接状态、收发队列与内存账本的是 `struct sock`，三者的边界清楚，任意一层都不需要知道下一层内部的字段布局。

这里有两张函数表容易混淆，`proto_ops` 是 socket 层的协议族操作表，`inet_stream_ops` 把 `connect`、`accept`、`sendmsg`、`recvmsg`、`shutdown` 映射到 inet 层函数，`proto` 是更下面的协议操作表，`tcp_prot` 把 `close`、`connect`、`disconnect`、`accept`、`ioctl`、`sendmsg`、`recvmsg`、`sendpage` 映射到 TCP 实现，前者解决「这个 fd 是哪种 socket」，后者解决「这个 sock 用哪种传输协议」。

`struct socket` 自己还有一组状态字段，`SS_UNCONNECTED`、`SS_CONNECTING`、`SS_CONNECTED`、`SS_DISCONNECTING` 表示连接在 socket 层的结果，`sk` 字段指向真正的 `struct sock`，`wq` 字段保存等待队列，`sock_hold()` 与 `sock_put()` 管理 `struct sock` 的引用计数，`sock_alloc_file()` 把 socket 与 file 绑定，`sock_release()` 才负责最终的拆除。

沿着 `struct sock` 往下看，内核用嵌套结构体在 C 语言里实现了一套类似继承的层次，`sock_common` 是最底层的公共前缀，放着四元组、状态、哈希节点与引用计数，`struct sock` 在其上扩展出队列、等待队列、缓冲区额度与回调指针，`inet_sock` 再叠加地址、端口、TTL 与 IP 选项，`inet_connection_sock` 加上重传与延迟确认定时器，`tcp_sock` 最终放上序号、窗口、拥塞与 RTT 状态。

把这些层次画出来，就是一条从文件接口到 TCP 状态的嵌套链。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    FD["文件描述符 fd"] --> FILE["struct file<br/>f_op 与 private_data"]
    FILE --> SOCKET["struct socket<br/>type、ops、sk 与 wq"]
    SOCKET --> SC["struct sock_common<br/>四元组、状态与引用计数"]
    SC --> SK["struct sock<br/>收发队列、缓冲区额度与回调"]
    SK --> INET["struct inet_sock<br/>地址、端口、TTL 与 IP 选项"]
    INET --> ICSK["struct inet_connection_sock<br/>重传与延迟确认定时器"]
    ICSK --> TCP["struct tcp_sock<br/>序号、窗口、RTT 与拥塞状态"]
```

如上图所示，每一层都只声明自己这一层需要的字段，却天然拥有全部祖先字段，`sock_common` 放在最前面，使 `struct sock`、`inet_sock` 与 `tcp_sock` 的首地址保持一致，`inet_sk(sk)` 与 `tcp_sk(sk)` 这类取址宏本质上只是一次零开销的指针转换，不需要虚函数表或运行时类型检查，**`struct sock` 的嵌套让通用代码只看公共字段、协议实现直接访问最外层状态，分层与零开销同时成立**。

这种布局带来一个直接的工程后果，凡是只操作队列、额度与等待队列的代码，都可以只接收 `struct sock *`，TCP、UDP 与 Unix Socket 都能复用这套基础设施；凡是需要读写拥塞窗口、序号或 TCP 选项的代码，则必须先通过 `tcp_sk(sk)` 转换成 `struct tcp_sock *`，C 编译器在编译期就能确定偏移，不需要任何动态分派。

把 `struct sock` 与 `tcp_sock` 里最常用的字段摘出来，这个对象承载的职责会更具体。

```c
/* include/net/sock.h 与 include/net/tcp.h，字段节选并简化 */
struct sock {
    struct sock_common __sk_common;   /* 四元组、状态、哈希节点、引用计数 */
    socket_lock_t sk_lock;            /* 进程上下文与软中断的同步 */
    struct sk_buff_head sk_receive_queue;
    struct sk_buff_head sk_write_queue;
    struct sk_buff_head sk_error_queue;
    int sk_rcvbuf;                    /* 接收额度 */
    int sk_sndbuf;                    /* 发送额度 */
    atomic_t sk_rmem_alloc;           /* 已占用的接收 truesize */
    refcount_t sk_wmem_alloc;         /* 已分配的发送 truesize */
    int sk_wmem_queued;               /* 发送队列中的持久占用 */
    int sk_forward_alloc;             /* 预分配但尚未使用的额度 */
    struct socket_wq *sk_wq;          /* 等待队列 */
    void (*sk_data_ready)(struct sock *sk);
    void (*sk_write_space)(struct sock *sk);
    void (*sk_error_report)(struct sock *sk);
    void (*sk_state_change)(struct sock *sk);
    int sk_err;
    unsigned long sk_shutdown;
};
```

这段结构里，`sk_lock` 把用户进程的系统调用与软中断的收包路径分开，`sk_receive_queue` 与 `sk_write_queue` 分别承载接收与发送两个方向的数据，额度与占用字段构成内存账本，四个回调函数把「数据到达」「空间腾出」「连接出错」「状态变化」四类事件通知给等待者。

`sock_common` 里放的字段是所有 socket 都必须有的身份信息，`skc_daddr`、`skc_rcv_saddr` 与端口组成四元组，`skc_hash` 把对象挂进哈希表，`skc_family` 表示地址族，`skc_state` 保存协议状态，`skc_reuse`/`skc_reuseport` 记录地址复用选项，`skc_refcnt` 是引用计数，`skc_prot` 指向协议操作表，`skc_net` 指向所属网络命名空间。

`inet_sock` 在通用 socket 之上加入 IP 层字段，`inet_saddr`、`inet_daddr`、`inet_sport`、`inet_dport` 保存本端与对端地址端口，`inet_ttl`、`inet_tos`、`inet_id` 保存 TTL、服务类型与 IP ID 生成状态，`mc_list` 管理多播成员，`cork` 与 `pinet6` 则记录 TCP_CORK 状态与 IPv6 相关指针；`tcp_sock` 再叠加 `snd_una`、`snd_nxt`、`snd_wnd`、`snd_cwnd`、`snd_ssthresh`、`rcv_nxt`、`rcv_wnd`、`srtt_us`、`mdev_us`、`out_of_order_queue`、`rx_opt`、`mss_cache` 与 `tcp_header_len` 等字段，序号、窗口、RTT 与乱序队列都在这一层。

再往下看协议操作表，`tcp_prot` 把协议层的函数入口集中在一个结构体里，`proto_register()` 在模块初始化时注册它并按 `obj_size` 创建 slab 缓存，`sk_alloc()` 分配的正是这个缓存里的对象。

```c
/* net/ipv4/tcp_ipv4.c，tcp_prot 节选并简化 */
struct proto tcp_prot = {
    .name        = "TCP",
    .owner       = THIS_MODULE,
    .close       = tcp_close,
    .connect     = tcp_v4_connect,
    .disconnect  = tcp_disconnect,
    .accept      = inet_csk_accept,
    .ioctl       = tcp_ioctl,
    .init        = tcp_v4_init_sock,
    .destroy     = tcp_v4_destroy_sock,
    .shutdown    = tcp_shutdown,
    .setsockopt  = tcp_setsockopt,
    .sendmsg     = tcp_sendmsg,
    .recvmsg     = tcp_recvmsg,
    .obj_size    = sizeof(struct tcp_sock),
};
```

这张表说明了为什么 `inet_sendmsg()` 只需要一句 `sk->sk_prot->sendmsg` 就能进入 TCP，`sk_prot` 在 `socket()` 创建对象时就根据协议类型选好，之后无论是 `read()`、`write()` 还是 `sendfile()`，最终都会落到这张表里的函数指针上。

创建路径上还有几个与对象链相关的细节，`socket()` 的 `type` 参数可以按位或进 `SOCK_CLOEXEC` 与 `SOCK_NONBLOCK`，内核在创建文件时就一次性设置好关闭时关闭与阻塞标志，不需要再调用 `fcntl()`；`sock_map_fd()` 通过 `get_unused_fd_flags()` 拿到一个空闲 fd，`sock_alloc_file()` 把 `file->private_data` 指向 `struct socket`，此后应用拿到的 fd 与内核对象链就绑定在一起。

对象的分配与释放由 `sk_alloc()` 与 `sk_free()` 负责，`sk_alloc()` 从 `sk->sk_prot->slab` 指向的协议专用缓存里取对象，TCP 的对象来自 `tcp_prot` 注册的 `TCP` slab，UDP 则来自 `UDP` slab，初始化函数如 `tcp_v4_init_sock()` 会把热路径需要的默认值预先填好，避免每次连接建立都重新初始化全部字段。

`struct sock` 的引用计数 `sk_refcnt` 用原子操作维护，`sock_hold()` 增加引用、`sock_put()` 减少引用，只有减到零时才会调用 `sk_free()` 归还 slab，网络收包路径常在软中断上下文里持有引用，而关闭路径在进程上下文里释放引用，所以引用计数必须原子化，关于 slab 分配器本身的机制可以对照 [[Linux/内存管理/02 物理内存管理：Buddy System 与 Slab 分配器的设计哲学|物理内存管理]]。

除了完整的 `tcp_sock`，内核还为两类特殊阶段的连接准备了轻量对象，第一类是握手进行到一半的 `request_sock`，TCP 对应 `tcp_request_sock`，它没有完整的发送与接收队列，只保存四元组、序号与定时器，SYN 洪峰下大量半连接都停留在这种对象上；第二类是进入 TIME_WAIT 的 `inet_timewait_sock`，它只保留四元组、状态与定时器，不再保留拥塞窗口与缓冲区。

这两个轻量对象都与 `sock_common` 共享前缀，`inet_timewait_sock` 甚至可以直接挂在 ehash 上被查找路径当成状态为 `TCP_TIME_WAIT` 的对象处理，`request_sock` 则挂在监听 socket 的半连接队列里，第三次握手完成后才升级为完整 `tcp_sock`，这种按职责分配对象重量的做法直接决定了百万连接场景下的内存底座。

对象关闭后如果不满足立刻释放的条件，会进入 orphan 状态，`sock_orphan()` 把 `sk_socket` 置空并标记 `SOCK_DEAD`，已经进入发送队列的数据仍由内核继续发送和重传，`/proc/net/sockstat` 里的 `orphan` 计数就是这类对象数量，`tcp_max_orphans` 给它们设了上限，应用高频关闭连接而链路状态不佳时，orphan 与待发送数据会一起堆积，这部分会在最后一节结合 `skmem` 一起看。

`/proc/slabinfo` 里的 `TCP`、`tw_sock_TCP` 与 `request_sock_TCP` 几行，分别对应当前活跃的完整 TCP 对象、TIME_WAIT 轻量对象与半连接对象，`active_objs` 与 `num_objs` 能直接给出对象数量，容量盘点时先看这几个数字，比在应用层估算连接数更接近内核的真实占用。

## 两条队列与一笔账：truesize 如何记录缓冲占用

很多资料把发送缓冲区与接收缓冲区说成两块固定大小的数组，这是最容易误导人的简化，Linux 的缓冲区本质上是两条 skb 队列加上一组以 truesize 为单位的额度计数器，队列决定数据的顺序，计数器决定还能不能再放。

发送方向上，应用通过 `tcp_sendmsg()` 写入的数据被切成 skb 挂进 `sk_write_queue`，已经发出但未确认的 skb 仍留在这条队列里，`tcp_send_head(sk)` 指向下一条尚未发送的 skb，`snd_una` 与 `snd_nxt` 标记已确认与已发送的位置，收到 ACK 后 `tcp_clean_rtx_queue()` 从队列头部摘掉被确认的 skb 并释放内存。

接收方向上有两条队列，`sk_receive_queue` 挂在 `struct sock` 上，存放已经按序到达、等待应用读取的 skb，TCP 的 `out_of_order_queue` 挂在 `tcp_sock` 上，用红黑树存放序号超前到达的乱序 skb，等缺口补齐后再由 `tcp_ofo_queue()` 搬到接收队列，`sk_error_queue` 存放异步错误，`sk_backlog` 则是在 socket 被进程上下文锁住时暂存软中断送来的包。

这里需要区分 backlog 与 listen 队列，`sk_backlog` 属于普通连接 socket，解决的是进程持有 socket 锁时软中断不能直接处理收包的问题，处理 backlog 的代码在 `release_sock()` 里，而 accept 队列挂在监听 socket 上，放的是已完成握手的子 socket，两者名字相近但作用完全不同。

缓冲区有四组关键数字，接收侧是额度 `sk_rcvbuf` 与当前占用 `sk_rmem_alloc`，发送侧是额度 `sk_sndbuf` 与当前占用 `sk_wmem_alloc`，另外还有两个辅助计数字段 `sk_wmem_queued` 与 `sk_forward_alloc`，前者记录留在发送队列中的持久占用，后者记录已经从全局额度中预支、尚未落到具体 skb 上的内存。

这些计数器统一以 `truesize` 记账，`skb->truesize` 表示这个 skb 真实占用多少内存，包含 `struct sk_buff` 头、`skb_shared_info`、按页对齐分配的数据区以及页片段，而不是应用写入的载荷字节数，一个只写 1 字节的 send 也会产生接近 2 KB 的 truesize，**缓冲区的账本以 truesize 为货币，因为内核要限制的是真实内存**。

按 truesize 记账的后果在小包场景被放大，应用每次 `send()` 一个字节，内核都要分配一个完整 skb 并计入约 2 KB 的额度，发送缓冲区默认几十 KB 的额度会被几万次小写入迅速用完，高频小包要么在用户态攒批、要么用 `writev()` 合并，要么接受更早到来的 `EAGAIN`。

记账的回收依赖 skb 的析构函数，发送方向 `skb_set_owner_w()` 把 `skb->sk` 设为所属 socket、把析构函数设为 `sock_wfree`，当这个 skb 的最后一份引用释放时，`sock_wfree()` 把它的 `truesize` 从 `sk_wmem_alloc` 与 `sk_wmem_queued` 里扣掉，空间恢复后由 TCP 在 ACK 清理路径里调用 `sk_write_space()` 唤醒写者；接收方向 `skb_set_owner_r()` 设置 `sock_rfree`，释放时从 `sk_rmem_alloc` 里扣掉并调用 `sk_mem_uncharge()`，接收队列的额度随之回升。

把这两个析构函数的动作压缩成简化伪代码，发送与接收两本账的回收方式就一目了然了。

```c
/* 简化示意：skb 释放时如何扣减缓冲区的账 */
sock_wfree(skb) {
    sk = skb->sk;
    sk->sk_wmem_queued -= skb->truesize;
    sk_mem_uncharge(sk, skb->truesize);
    refcount_sub_and_test(skb->truesize, &sk->sk_wmem_alloc);
}

sock_rfree(skb) {
    sk = skb->sk;
    atomic_sub(skb->truesize, &sk->sk_rmem_alloc);
    sk_mem_uncharge(sk, skb->truesize);
}
```

这段伪代码省略了引用归零后的 `__sk_free()` 与统计更新，但两条记账主线很清楚，发送侧的 `sk_wmem_queued` 与 `sk_wmem_alloc` 同时下降，接收侧的 `sk_rmem_alloc` 下降，两侧都会通过 `sk_mem_uncharge()` 把占用的全局额度还给网络命名空间，`sk_write_space()` 与接收窗口更新则分别由 TCP 的 ACK 清理路径和应用读取后的 `tcp_cleanup_rbuf()` 负责触发。

`sk_wmem_alloc` 与 `sk_wmem_queued` 之间的差异也解释了为什么 `ss` 里要同时显示 `t` 与 `w`，`t` 是带发送归属的所有 skb 引用之和，可能包含正在释放、重传或被克隆持有的部分，`w` 是仍在发送队列里的持久数据，应用看到发送队列积压时应当以 `w` 与 `Send-Q` 为主，看到对象迟迟不释放时才去关注 `t` 与 `sk_wmem_alloc` 是否归零。

`sk_backlog` 的处理方式值得单独讲一句，当进程上下文持有 socket 锁时，软中断不能直接进入正常的接收路径，于是把 skb 挂到 `sk_backlog` 并增加 `sk_backlog.len`，等进程调用 `release_sock()` 释放锁时，`__release_sock()` 会把 backlog 里的包逐个交给 `sk_backlog_rcv` 处理，这个机制避免了「进程持锁睡眠」与「软中断丢包」的两难，也让 `ss` 的 `bl` 字段有了明确的含义。

`sk_wmem_queued` 与 `sk_wmem_alloc` 的差别值得单独点出，`sk_wmem_alloc` 统计所有带发送归属的 skb 引用，包括重传、克隆与正在释放途中的对象，`sk_wmem_queued` 统计的是真正留在 `sk_write_queue` 中等待确认的持久数据，发送路径判断「还有没有空间」看的是 `sk_wmem_queued` 与 `sk_sndbuf` 的比较，而 socket 生命周期结束后 `sk_wmem_alloc` 是否归零决定对象能否释放。

额度之外还有全局上限，`sk_rmem_schedule()` 在接收入队前检查单个 socket 的 `sk_rcvbuf` 与 `sk_rmem_alloc`，还会通过 `__sk_mem_raise_allocated()` 检查整个网络命名空间的 TCP 内存占用，`tcp_mem` 的三个阈值以页为单位，分别对应低水位、压力水位与高水位，超过压力水位时 `sk_under_memory_pressure()` 返回真，新的分配会被拒绝或触发回收，超过高水位则更激进地收缩。

`__sk_mem_raise_allocated()` 的判断并不是只看一个全局计数器，它会根据 `sk->sk_prot->memory_allocated` 指向的原子计数与 `sk_prot->memory_pressure` 状态判断当前是否超过压力水位，再决定是直接允许、允许但进入压力状态，还是返回失败让调用方走裁剪与丢弃路径，`tcp_memory_allocated` 记录的就是整个网络命名空间里 TCP 缓冲区的已分配页数。

`sk_rmem_schedule()` 的调用点分布在接收入队与乱序入队两处，它既检查 `sk_rcvbuf` 这个单 socket 上限，也检查全局 `tcp_mem`，返回假时调用方要么先调用 `tcp_prune_queue()` 腾出空间，要么丢弃当前 skb 并增加丢弃计数，这个设计把「单连接额度」与「全网额度」两层约束统一收口到一个函数里，调参时也就有了明确的定位入口。

`sk_forward_alloc` 是这套账本里的预分配机制，内核按页从全局额度里预支内存，再以更小的粒度分配给 skb，`sk_mem_charge()` 与 `sk_mem_uncharge()` 负责在 socket 级别调整已计费页数，这样既避免了每个小包都去原子地更新全局计数，又能保证最终释放时全局账目对齐，代价是排查时 `sk_rmem_alloc` 与 `sk_forward_alloc` 要分开看。

容器环境里还有另一层账本，cgroup v2 的 `memory.stat` 包含 `sock` 字段，套接字缓冲区占用的内存会记到对应 memcg 上，容器的 `memory.max` 与宿主机的 `tcp_mem` 是两套独立限制，容器内连接数不多但缓冲区很大时同样可能触发内存回收，排查容器 OOM 时不能只看匿名内存与 Page Cache，关于 cgroup 内存记账细节可以对照 [[Linux/内存管理/08 CGroups 内存子系统：容器内存隔离的底层实现|CGroups 内存子系统]]。

把两条队列与两组计数器画在一起，发送与接收的压力方向就清楚了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    APP1["应用 send()"] -->|"拷贝并分配 skb"| WQ["sk_write_queue<br/>未确认数据"]
    WQ -->|"tcp_transmit_skb"| NET["网络与对端"]
    NET -->|"ACK 确认"| CLEAN["tcp_clean_rtx_queue"]
    CLEAN -->|"sock_wfree 扣减 truesize"| WMEM["sk_wmem_alloc 下降"]
    NET -->|"报文入队"| RQ["sk_receive_queue<br/>待读取数据"]
    RQ -->|"recv 取走"| APP2["应用 recv()"]
    RQ -->|"sock_rfree 扣减 truesize"| RMEM["sk_rmem_alloc 下降"]
    WMEM -->|"sk_write_space 唤醒"| APP1
```

如上图所示，发送方向的额度随 ACK 释放，释放后通过 `sk_write_space` 唤醒等待的写者，接收方向的额度随应用读取释放，释放后接收窗口才有空间通告给对端，**发送缓冲区把拥塞翻译成写等待，接收缓冲区把读得慢翻译成窗口收缩**。

从这张图还能看出缓冲区与协议机制的分工，发送缓冲区保存的是已经接受但未必已发送或已确认的字节，接收缓冲区保存的是已经到达但未必已经按序或已经被应用读取的字节，两者都不等于 NIC 的 RX/TX 描述符环，描述符环走的是 DMA，缓冲区走的是 skb 与 truesize 账本，排障时不要把 `ethtool -g` 的环大小与 `ss -m` 的缓冲区大小混为一谈。

## 额度与自动调节：SO_SNDBUF、SO_RCVBUF 与 tcp_rmem/wmem

额度从哪里来，默认由 `tcp_rmem` 与 `tcp_wmem` 两个三元组决定，应用可以用 `SO_RCVBUF` 与 `SO_SNDBUF` 覆盖，内核在两者之间做取舍，而且覆盖的语义里藏着翻倍与关闭自动调节两个容易踩的细节。

`net.ipv4.tcp_rmem` 的三个值依次是最小值、默认初始值、自动调节上限，`net.ipv4.tcp_wmem` 同理，连接建立时接收与发送缓冲区从默认值起步，之后由自动调节向上下限之间伸缩；`net.core.rmem_max` 与 `net.core.wmem_max` 则是 `setsockopt()` 的硬上限，普通进程不能通过 `SO_RCVBUF`/`SO_SNDBUF` 越过它，`SO_RCVBUFFORCE`/`SO_SNDBUFFORCE` 需要 `CAP_NET_ADMIN` 才能绕过。

`SO_SNDBUF` 与 `SO_RCVBUF` 的翻倍规则来自协议开销预留，应用传入的数值先被截到 `wmem_max`/`rmem_max`，再乘以 2 写入 `sk_sndbuf`/`sk_rcvbuf`，所以设置 64 KB 实际生效的额度是 128 KB 左右，`ss -m` 里的 `tb` 与 `rb` 显示的是内核生效值，应用如果按自己传入的数值估算可用空间，很容易误判。

更关键的是锁定语义，`setsockopt()` 会设置 `sk_userlocks` 里的 `SOCK_SNDBUF_LOCK` 或 `SOCK_RCVBUF_LOCK`，自动调节一旦看到锁定的额度就不再扩张，连接从此被钉死在手动值上，很多「设置了缓冲区吞吐反而变差」的案例，根因都是这条连接原来可以自动涨到几 MB，被一行祖传的 `setsockopt()` 关掉了自动调节。

```c
/* setsockopt 的调用与内核生效值的简化关系 */
int buf = 262144;
setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &buf, sizeof(buf));
/* 内核大致执行：
 * val = min(buf, sysctl_wmem_max);
 * sk->sk_sndbuf = max(val * 2, SOCK_MIN_SNDBUF);
 * sk->sk_userlocks |= SOCK_SNDBUF_LOCK;
 */
```

这段简化代码说明了三件事，传入值先受全局上限约束，再翻倍写入内核字段，同时打上用户锁定标志，之后 `tcp_sndbuf_expand()` 不会再根据拥塞窗口去扩张 `sk_sndbuf`，因此调小值可能限制带宽时延积，调大值则要承担连接数乘以额度的内存成本。

接收侧的自动调节由 `tcp_moderate_rcvbuf` 控制，默认开启，`tcp_rcv_space_adjust()` 在 `tcp_recvmsg()` 读走数据后记录本次读取的字节数与时间间隔，据此估算对端需要的接收窗口，再把 `sk_rcvbuf` 向 `tcp_rmem` 的上限抬升，同时用 `rcv_ssthresh` 限制通告窗口扩张的速度，避免应用突然大量读取时窗口一次性放得过大。

把接收侧的自动调节写成示意逻辑，它本质上是一个根据实际读取速度调整额度的反馈环。

```c
/* net/ipv4/tcp_input.c，tcp_rcv_space_adjust 的简化示意 */
if (sock_net(sk)->ipv4.sysctl_tcp_moderate_rcvbuf &&
    !(sk->sk_userlocks & SOCK_RCVBUF_LOCK)) {
    /* 根据本次读取字节数与距上次调整的时间估算下一轮窗口需求 */
    space = 估算出的接收窗口需求;
    if (space > sk->sk_rcvbuf) {
        sk->sk_rcvbuf = min(space * 2, sysctl_tcp_rmem[2]);
        tp->rcv_ssthresh = max(tp->rcv_ssthresh, space);
    }
}
```

这段示意代码只保留主干，真实实现还考虑了时间间隔、一次读取跨越多个 skb、全局内存压力与 `window_clamp` 的约束，但可以看出内核并没有为每条连接预设一个固定的大缓冲区，而是等应用实际表现出读取能力之后才逐步放额度，如果应用读得慢，`space` 上不去，`sk_rcvbuf` 也就停在较小的值，这正是自动调节能在高连接数下节省内存的原因。

发送侧的自动调节由 `tcp_sndbuf_expand()` 完成，它不单独测量链路，而是直接看 `snd_cwnd` 与 `mss_cache`，当拥塞窗口增长到当前 `sk_sndbuf` 容纳不下时，把 `sk_sndbuf` 向 `tcp_wmem` 的上限扩张，这种拿协议自身状态当容量信号的做法，让发送缓冲区与拥塞控制共享同一份事实来源，不会出现窗口涨了而缓冲区没跟上的错位。

发送侧的扩张逻辑可以类推成同样简单的示意，`snd_cwnd * mss_cache` 表示当前拥塞窗口能容纳的字节数，`sk_sndbuf` 至少要覆盖这个量，否则应用写入的数据还没填满窗口就会被缓冲区卡住。

```c
/* 发送侧自动调节的简化示意 */
if (!(sk->sk_userlocks & SOCK_SNDBUF_LOCK)) {
    target = tp->snd_cwnd * tp->mss_cache;
    if (sk->sk_sndbuf < target)
        sk->sk_sndbuf = min(target, sysctl_tcp_wmem[2]);
}
```

这段逻辑解释了为什么发送缓冲区的自动增长总是滞后于拥塞窗口一点点，因为 `sk_sndbuf` 是在 ACK 推进、`snd_cwnd` 更新之后才被检查并扩张的，同时也解释了为什么 `tcp_wmem` 的上限必须至少覆盖 BDP，否则拥塞窗口再大，缓冲区也只能容纳上限那么多在途数据。

自动调节也有失效场景，如果链路带宽时延积很大而 `tcp_rmem`/`tcp_wmem` 的上限偏小，自动调节再聪明也涨不上去，例如 10 Gbps、8 ms RTT 的链路 BDP 约为 10 MB，而默认 `tcp_rmem` 上限约 6 MB、`tcp_wmem` 上限约 4 MB，窗口会被系统上限卡住，这类场景需要先把全局上限调到与 BDP 匹配，再确认应用没有用 `setsockopt()` 锁定额度。

调整 `tcp_rmem`/`tcp_wmem` 上限时还要注意单位与副作用，三元组的单位是字节，`tcp_mem` 的单位是页，`net.core.rmem_max`/`wmem_max` 限制的是 `setsockopt()` 传入的数值而不是自动调节的上限，修改 `tcp_rmem[2]` 后已有连接不会自动把当前 `sk_rcvbuf` 跳到新上限，需要新流量触发 `tcp_rcv_space_adjust()` 才会逐步长上去，已有连接要立即生效通常得重建，这也是线上调参后观察不到变化的原因之一。

接收侧还有一个时序上的边界，窗口缩放因子在三次握手时按当时的接收缓冲区上限协商，连接建立后不能再改，所以接收缓冲区相关的 `SO_RCVBUF` 最好在 `listen()` 或 `connect()` 之前设置，监听 socket 上的设置会被 accept 出来的子 socket 继承，连接建立后再把 `sk_rcvbuf` 调大，窗口字段与缩放因子已经固定，实际能通告的窗口可能仍受旧上限约束。

窗口缩放因子与接收额度之间的关系值得展开，TCP 头的窗口字段只有 16 位，移位因子在 SYN 与 SYN-ACK 报文里各通告一次，双方取较小值作为连接的缩放因子，内核在 `tcp_select_initial_window()` 里根据当前 `sk_rcvbuf` 与 `window_clamp` 决定初始窗口与缩放因子，因此监听 socket 上提前设置的 `SO_RCVBUF` 会直接影响握手阶段的协商结果，连接建立后再改额度就只能在这个已经协商好的缩放范围内调整窗口。

`SO_RCVLOWAT` 与 `SO_RCVTIMEO` 经常和缓冲区设置一起出现，但它们的语义与额度无关，`SO_RCVLOWAT` 决定 `select()`/`poll()`/`epoll` 认为「可读」所需的最少字节数，`SO_RCVTIMEO` 决定阻塞读等待多久后返回，`SO_SNDTIMEO` 决定发送等待多久后返回，把它们当成缓冲区参数去调，只会让行为更难预测。

查看当前额度与全局上限可以用几条命令，`sysctl` 读出三元组与全局上限，`ss -tnm` 读出单条连接的 `rb`/`tb` 与 `r`/`t`，对比全局上限与连接实际值，就能判断窗口是被应用锁定、被系统上限卡住，还是根本没有在增长。

```bash
$ sysctl net.ipv4.tcp_rmem net.ipv4.tcp_wmem net.ipv4.tcp_mem
net.ipv4.tcp_rmem = 4096	131072	6291456
net.ipv4.tcp_wmem = 4096	16384	4194304
net.ipv4.tcp_mem = 3781503	5042004	7563006
```

上面输出里的 `tcp_rmem` 与 `tcp_wmem` 单位是字节，`tcp_mem` 的三个值单位是页，示例中的数值随内核版本与物理内存规模变化，比较时先用 `getconf PAGESIZE` 换算，再把 `net.core.rmem_max`/`wmem_max` 与 `tcp_rmem`/`tcp_wmem` 一起看，才能还原一条连接实际被哪一层上限约束。

还有一个常被忽略的上限是 `tcp_mem`，它不区分单条连接，而是约束整个网络命名空间里所有 TCP socket 的缓冲内存，很多连接同时活跃时，即使每条连接的 `sk_rcvbuf` 与 `sk_sndbuf` 都很合理，全局额度也可能先到压力水位，此时内核会降低新分配的许可并让部分连接收缩缓冲区，表现为吞吐突然下降而单连接参数看起来完全正常。

`tcp_mem` 的三个阈值分别对应低水位、压力水位与高水位，低水位以下内核不做额外限制，介于压力与高水位之间时 `tcp_memory_pressure` 置位，发送与接收路径会感受到内存压力并减少新分配，超过高水位后内核会尝试回收 socket 缓存，回收失败就拒绝新分配，这层限制是整个网络命名空间共享的，容器之间如果在同一个 netns 里跑服务，它们的缓冲内存会互相挤占同一个 `tcp_mem` 额度。

`ss -tnm` 与 `sysctl` 的组合不足以看清压力，还需要 `cat /proc/net/sockstat` 里的 `mem` 页数与 `tcp_mem` 比较，并观察 `nstat -az` 中 `TcpExtTCPMemoryPressures` 之类的压力计数是否增长，如果压力计数持续上升而单条连接的 `r`/`t` 并不高，说明问题来自连接数量与全局额度的组合，而不是某一条连接把缓冲区占满。

**自动调节的默认值是内核用协议状态做的估计，一次 `setsockopt()` 会把估计权连同额度一起收回应用。**

## 接收路径：入队、溢出与背压

接收路径要回答的问题是，报文从 `tcp_v4_rcv()` 进来之后，如何被排序、计入 `sk_rmem_alloc`、放进接收队列，以及在内存不足时如何被裁剪或丢弃。

`tcp_v4_rcv()` 找到 socket 后经 `tcp_v4_do_rcv()` 进入 `tcp_rcv_established()`，快路径在确认序号、更新窗口与 ACK 之后调用 `tcp_data_queue()` 处理载荷，如果新 skb 的序号正好接在队尾 `rcv_nxt` 之后且接收队列没有乱序缺口，`tcp_queue_rcv()` 会把它挂到 `sk_receive_queue` 尾部，并调用 `skb_set_owner_r()` 把 truesize 计入 `sk_rmem_alloc`。

快路径的判断条件值得说清，只有报文序号等于 `rcv_nxt`、没有异常标志、时间戳与窗口检查都通过时，`tcp_rcv_established()` 才会走无锁或轻量锁的快速处理分支，否则会退回 `tcp_rcv_state_process()` 的慢路径，慢路径要处理紧急数据、窗口更新、乱序、重传与状态变化，快慢路径的分工让绝大多数正常数据包只付出很少的检查成本。

把 `tcp_data_queue()` 的主干压缩成示意代码，入队、额度与窗口推进的关系就更清楚。

```c
/* net/ipv4/tcp_input.c，tcp_data_queue 的简化示意 */
if (TCP_SKB_CB(skb)->seq == tp->rcv_nxt) {
    if (!sk_rmem_schedule(sk, skb, skb->truesize))
        tcp_prune_queue(sk);
    skb_set_owner_r(skb, sk);          /* 计入 sk_rmem_alloc */
    __skb_queue_tail(&sk->sk_receive_queue, skb);
    tp->rcv_nxt = TCP_SKB_CB(skb)->end_seq;
    sk->sk_data_ready(sk);             /* 数据就绪，唤醒读者 */
} else {
    tcp_data_queue_ofo(sk, skb);       /* 序号超前，进入乱序队列 */
}
```

这段示意代码省略了 `tcp_queue_rcv()` 的合并优化、乱序队列的合并与裁剪、SACK 生成、`tcp_ack_snd_check()` 的延迟确认判断与窗口更新，但保留了三个关键动作，检查并记录额度、把 skb 挂到按序队列、推进 `rcv_nxt` 并通知等待者，读者看到的每一个「数据可读」事件最终都来自这里的 `sk_data_ready()`。

如果序号超前，skb 会进入 `tcp_data_queue_ofo()` 插入 `out_of_order_queue` 红黑树，乱序数据同样计入 `sk_rmem_alloc`，并触发 SACK 选项的生成，等缺口被补上后 `tcp_ofo_queue()` 把能接上的 skb 从红黑树搬到接收队列，若乱序队列过长或占用过多内存，`tcp_prune_ofo_queue()` 会从树里删掉部分数据释放额度。

乱序队列的插入与合并是 TCP 接收侧比较复杂的一段，`tcp_data_queue_ofo()` 用序号在红黑树里找到相邻节点，如果新 skb 与已有节点序号重叠就做裁剪或合并，否则插入并标记需要发送 SACK，`tcp_ofo_queue()` 只在补齐 `rcv_nxt` 缺口时把节点搬到接收队列，乱序队列本身的节点同样计入 `sk_rmem_alloc` 与 `sk_forward_alloc`，所以它在 `ss -m` 里不会单独出现，但会反映在 `r` 与 `Recv-Q` 的差异上。

接收窗口的通告值来自 `tcp_select_window()`，它用 `sk_rcvbuf` 扣除 `sk_rmem_alloc` 与 `sk_forward_alloc` 之后的可用空间，再受 `rcv_ssthresh` 与 `window_clamp` 约束，得到一个不超过对端窗口缩放能力的值，`rcv_wnd` 与 `rcv_wup` 记录上次通告的窗口边界，只有当可用空间增长到一定程度时才会主动发窗口更新 ACK，避免每读走一点数据就发一个纯 ACK。

`window_clamp` 是接收窗口的另一个上限，它来自路由与连接建立时的初始窗口计算，接收端在通告窗口时既不能超过 `sk_rcvbuf` 的可用空间，也不能超过对端缩放因子能解释的范围，`tcp_select_window()` 在两者之间取小值，并在需要时调整 `rcv_wnd` 与 `rcv_wup`，这也是为什么即使你把 `sk_rcvbuf` 调得很大，如果握手时协商的缩放因子不够，通告窗口仍可能上不去。

正常路径下，接收窗口会先于缓冲区耗尽把对端挡住，应用读得慢，通告窗口逐渐缩小到零，发送方进入零窗口探测，数据不会在本地无限堆积，所以 `sk_rmem_alloc` 触顶通常不是因为顺序到达的流量太多，而是乱序队列膨胀、零窗口探测、全局内存压力或窗口更新不及时共同造成的。

当 `sk_rmem_schedule()` 判断额度不足时，内核会先调用 `tcp_prune_queue()` 尝试腾空间，第一步是 `tcp_collapse()`，把接收队列里相邻的多个 skb 合并成更少的大 skb，合并掉的是每个 skb 的结构体与页对齐开销，载荷数据本身不丢，第二步是 `tcp_prune_ofo_queue()` 删掉乱序队列里最老或最不必要的数据，若仍然放不下，新到的 skb 才会被丢弃并计入 `TcpExtPruneCalled` 与 `TcpExtRcvCollapsed` 等计数器。

`tcp_collapse()` 的合并过程本身需要分配新 skb 并拷贝数据，因此它只在额度紧张时才会触发，且通常从接收队列头部开始扫描，把相邻的、序号连续且没有特殊标志的 skb 合并成一个更大的 skb，合并后的 skb 仍按 truesize 记账，但多个 skb 的结构体与页对齐头开销被省掉，这就是 `TcpExtRcvCollapsed` 计数增长时通常伴随软中断 CPU 上升的原因。

溢出丢弃的语义与发送侧完全不同，发送缓冲区满时应用会阻塞或拿到 `EAGAIN`，而接收缓冲区溢出时软中断不能睡眠等待，内核只能丢弃报文，丢失的报文不会被确认，对端会按超时或快速重传补发，应用对此毫无感知，只有在计数器上才能看到 `prune` 与乱序重传的增长，**接收路径的溢出不是异常分支，而是背压链条在内存压力下的最后一道保险**。

把溢出阈值算成时间会更直观，假设一条连接的接收缓冲区为 128 KB、对端以 1 Gbps 灌入数据，按线速换算约 125 MB/s，缓冲区从空到满只需要约 1 毫秒，应用如果在 GC、锁竞争或调度延迟里停住几毫秒，窗口就会先关闭，若此时网络还有乱序与重传，乱序队列与窗口探测会进一步放大内存占用，这也是长连接服务强调读线程不能被业务逻辑阻塞的原因。

应用读取时 `tcp_recvmsg()` 进入 `tcp_recvmsg_locked()`，按 `sk_receive_queue` 队头的 skb 拷贝数据到用户缓冲区，`skb_copy_datagram_iter()` 处理线性区与页片段的拷贝，读完后 `sk_eat_skb()` 或 `tcp_eat_recv_skb()` 把 skb 从队列摘除并触发 `sock_rfree` 扣减 `sk_rmem_alloc`，随后 `tcp_cleanup_rbuf()` 根据释放的空间调用 `tcp_rcv_space_adjust()` 并判断是否需要发送窗口更新。

这里有一个容易忽视的顺序，`sk_data_ready()` 是在数据入队时被调用的，它唤醒等待读取的进程或 epoll 回调，而应用读走数据之后通常不会再次触发 `sk_data_ready()`，除非又有新数据到达，所以「可读」事件的产生与消费是两条不同的路径，读空缓冲区后没有新数据，epoll 不会因为「还有空间可读」再报一次可读。

`sk_data_ready()` 的默认实现是 `sock_def_readable()`，它遍历 `sk_wq` 上的等待队列并把事件掩码传给唤醒函数，如果 socket 被 epoll 管理，等待队列上挂的是 epoll 的回调函数，唤醒时事件会进入 epoll 的就绪链表，如果应用启用了 `O_ASYNC` 与 `F_SETOWN`，`sk_wake_async()` 还会发送 `SIGIO`，同一个回调点因此同时服务阻塞读、多路复用与信号驱动三种模式。

```c
/* net/core/sock.c，sock_def_readable 的简化示意 */
void sock_def_readable(struct sock *sk)
{
    struct socket_wq *wq = rcu_dereference(sk->sk_wq);
    if (skwq_has_sleeper(wq))
        wake_up_interruptible_sync_poll(&wq->wait,
                                        EPOLLIN | EPOLLRDNORM | EPOLLRDBAND);
    sk_wake_async(sk, SOCK_WAKE_WAITD, POLL_IN);
}
```

这段代码把唤醒动作压缩成两行，`wake_up_interruptible_sync_poll()` 既唤醒睡眠的进程，也把 `EPOLLIN` 等事件交给挂在等待队列上的 poll 回调，`sk_wake_async()` 则处理信号驱动与异步通知，`sk_wq` 用 RCU 保护，避免 socket 关闭与唤醒并发时访问到已释放的等待队列。

`recv()` 的系统调用路径也经过这四层对象，`sock_read_iter()` 或 `sock_recvmsg()` 从 `struct file` 拿到 `struct socket`，经 `inet_recvmsg()` 调到 `tcp_recvmsg()`，如果队列为空且 socket 是阻塞的，就会进入等待队列睡眠，这段等待逻辑属于下一节发送路径与等待分岔的主题，但它与接收缓冲区的关系是，应用睡多久、醒来后能读多少，直接决定了通告窗口与 `sk_rmem_alloc` 的变化节奏。

把接收队列、乱序队列与溢出处理画在一张图上，可以看到一条报文在接收侧要经过的几道闸门。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    PKT["tcp_v4_rcv 收到报文"] --> CHK{"序号是否连续？"}
    CHK -->|"是"| Q["sk_receive_queue<br/>按序 skb 队列"]
    CHK -->|"否"| OFO["out_of_order_queue<br/>乱序红黑树"]
    OFO -->|"缺口补齐"| Q
    Q --> BUD{"sk_rmem_schedule 通过？"}
    BUD -->|"是"| ENQ["skb_set_owner_r 计入 sk_rmem_alloc"]
    BUD -->|"否"| PRUNE["tcp_prune_queue<br/>collapse 与剪枝乱序队列"]
    PRUNE -->|"腾出空间"| ENQ
    PRUNE -->|"仍不足"| DROP["丢弃报文并计数<br/>等待对端重传"]
    ENQ --> RECV["tcp_recvmsg 拷贝给应用"]
    RECV -->|"sock_rfree 扣减"| WIN["tcp_select_window 通告窗口回升"]
    DROP -->|"不确认"| PEER["对端重传恢复"]
```

如上图所示，按序报文与乱序报文走不同的容器，但共享同一本 `sk_rmem_alloc` 账本，额度不足时内核先整理再丢弃，丢弃的包靠对端重传恢复，**接收缓冲区上的背压是协议级的，应用读得慢时先收缩的是通告窗口**。

把这套机制写成简化伪代码，入队前的额度检查与溢出分支会更加清楚。

```c
/* 简化示意：接收入队与额度不足时的处理 */
if (!sk_rmem_schedule(sk, skb, skb->truesize)) {
    if (!tcp_prune_queue(sk))   /* 尝试 collapse 与裁剪乱序队列 */
        goto drop;
}
skb_set_owner_r(skb, sk);       /* 挂上 sock_rfree 并计入 sk_rmem_alloc */
__skb_queue_tail(&sk->sk_receive_queue, skb);
sk->sk_data_ready(sk);          /* 唤醒 recv 与 epoll 等待者 */
```

这段伪代码省略了乱序队列、SACK 与窗口更新，但保留了接收侧最关键的三步，先问额度、再挂析构并记账、最后入队并通知等待者，真实实现里 `tcp_queue_rcv()` 与 `tcp_data_queue()` 还会处理 `rcv_nxt` 推进、ACK 生成、快速确认与 `tcp_prune_ofo_queue()` 等分支。

## 发送路径与等待：tcp_sendmsg、ACK 释放与阻塞分岔

发送路径把应用写进来的字节搬进内核，交给 TCP 决定何时发出、何时重传，并在没有空间时让应用等待，它同时也是阻塞与非阻塞分岔最集中的地方。

一次 `send()` 从 `sock_sendmsg()` 进入 `inet_sendmsg()`，再调到 `tcp_sendmsg()` 与 `tcp_sendmsg_locked()`，函数一开始检查 `sk_err` 与 `sk_shutdown`，如果连接已经出错或写方向已关闭就返回 `EPIPE`，随后按 `iov_iter` 把用户数据拷贝进 skb，`sk_stream_alloc_skb()` 在需要时分配新的 skb，`skb_entail()` 把它挂到 `sk_write_queue` 尾部并把 truesize 记入 `sk_wmem_queued`。

把发送路径的主干压缩成示意代码，拷贝、记账、窗口检查与推送之间的顺序就能看清。

```c
/* net/ipv4/tcp.c，tcp_sendmsg_locked 的简化示意 */
while (iov_iter_count(from)) {
    if (!sk_stream_memory_free(sk)) {
        if (nonblock) {
            if (copied) break;          /* 已写入部分优先返回 */
            return -EAGAIN;
        }
        err = sk_stream_wait_memory(sk, &timeo);
        if (err) return err;
    }
    skb = sk_stream_alloc_skb(sk, 0, sk->sk_allocation, true);
    copy = 从用户态拷贝数据到 skb;
    skb_entail(sk, skb);                /* 挂到 sk_write_queue 并记账 */
    tcp_push(sk, flags, mss_now, ...);  /* 满足窗口与 Nagle 条件时发送 */
    copied += copy;
}
return copied;
```

这段示意代码省略了 `size_goal` 的计算、页片段填充、`MSG_MORE`/`TCP_CORK` 对 `tcp_push` 参数的影响、零拷贝发送与错误清理，但保留了发送路径最关键的三步，先确认缓冲区有空间、再把用户数据拷进 skb 并挂到队列、最后在窗口允许时推给 IP 层发送，发送缓冲区的额度与 TCP 的发送窗口在这里第一次汇合。

发送之前要过两道闸门，第一道是发送缓冲区额度，`sk_stream_memory_free()` 检查 `sk_wmem_queued` 是否小于 `sk_sndbuf` 以及当前是否处于全局内存压力，第二道是 TCP 发送窗口，`tcp_snd_wnd_test()` 与 `tcp_current_mss()` 判断对端接收窗口与拥塞窗口是否允许继续发送，Nagle 算法则决定小包是否先压在缓冲区里等待更多数据或 ACK。

`sk_stream_memory_free()` 的判断同时涉及单连接额度与全局内存压力，`sk_wmem_queued < sk_sndbuf` 只说明这条连接还有空间，如果 `sk_under_memory_pressure(sk)` 为真，即使单连接还有额度，发送路径也会被限速或等待，这也是为什么全局 `tcp_mem` 被占满时，看起来参数正常的连接会一起变慢的原因。

如果额度足够，`tcp_push()` 最终调用 `tcp_write_xmit()` 把队列里的数据按拥塞窗口与接收窗口发出，每个 skb 进入发送路径时在 `cb` 里记录序号与标志，发送后仍在 `sk_write_queue` 中等待 ACK 确认，只有确认到达后 `tcp_clean_rtx_queue()` 才会把它摘掉，所以发送缓冲区的占用曲线会随着 ACK 的节奏起伏。

`tcp_write_xmit()` 每次从队列里取出可以发送的 skb，检查 `snd_cwnd`、`snd_wnd` 与 Nagle 条件，满足时调用 `tcp_transmit_skb()` 构造 TCP 头并交给 IP 层，函数返回后 skb 仍留在队列上等待确认，只是状态从「尚未发送」变成「已发送未确认」，如果发送失败或需要重传，同一个 skb 会被再次交给 `tcp_transmit_skb()`，不需要重新拷贝数据。

当 `sk_stream_memory_free()` 返回假时，`tcp_sendmsg_locked()` 会调用 `sk_stream_wait_memory()`，这一步就是阻塞与非阻塞的分岔点，非阻塞 socket 立即返回 `-EAGAIN`，阻塞 socket 把自己挂到 socket 的等待队列上睡眠，等待条件为「缓冲区出现空间且没有内存压力」，被唤醒后再重新检查额度并继续拷贝尚未写入的数据。

等待条件里还包含一个容易被忽略的 `vm_wait` 判断，当系统整体内存水位紧张时，即使 socket 还有额度，`sk_stream_wait_memory()` 也会先等待内存压力缓解，这让发送路径在整机内存不足时能够主动退让，而不是继续把更多数据压进内核缓冲，等待被唤醒后函数会重新检查条件与剩余时间，超时则把已经写入的字节数返回给应用。

`sk_stream_wait_memory()` 使用 `sk_wait_event()` 配合 `TASK_INTERRUPTIBLE` 睡眠，睡眠期间如果收到信号会返回被中断，socket 层把错误转换成 `EINTR` 或重启系统调用，如果设置了 `SO_SNDTIMEO` 则等待受超时约束，超时后尚未写入的字节留在用户缓冲区，已经写入的部分已经返回或继续完成，应用必须处理部分写入，不能假设一次 `send()` 把所有字节都交给了内核。

部分写入是所有非阻塞与超时发送都必须处理的边界，应用看到的返回值可能小于请求长度，这意味着前面一部分字节已经进入发送队列，剩下的字节需要应用自己推进缓冲区偏移并在下一次可写事件或重试时继续发送，`tcp_sendmsg()` 在遇到 `EAGAIN` 时如果在本次调用中已经写入了部分数据，会优先返回已写入的字节数而不是错误，这样应用至少能知道进度，不会因为一次重试把已经写入的数据重复提交。

唤醒发送者的责任落在 `sock_wfree()` 与 `sk_write_space()` 上，ACK 确认数据后释放 skb、扣减 `sk_wmem_alloc` 与 `sk_wmem_queued`，TCP 层调用 `sk_write_space(sk)`，默认实现 `sock_def_write_space()` 唤醒等待队列上的写者并通知 poll/epoll 的 `EPOLLOUT`，所以应用看到的「可写」事件与内核里的「发送额度恢复」是同一件事的两个投影。

`sock_def_write_space()` 的唤醒逻辑与 `sock_def_readable()` 对称，它在 `sk_wq` 上调用 `wake_up_interruptible_sync_poll()` 并把 `EPOLLOUT | EPOLLWRNORM | EPOLLWRBAND` 作为事件掩码，阻塞写者与 epoll 因此共享同一个唤醒源，区别只在于阻塞写者醒来后要重新检查 `sk_stream_memory_free()`，而 epoll 把可写事件交给应用后由应用决定何时重试。

发送方向还有一组攒批开关，`MSG_MORE` 是按调用的提示，本次 `send()` 带上它后内核会尽量把数据留在发送队列，下一条不带该标志的调用再触发推送，`TCP_CORK` 是按连接的开关，打开后尽量把多个小包攒成 MSS 大小的段再发，适合协议头与正文分两次写入的场景，关闭时记得把剩余的尾部推出去，`TCP_NODELAY` 则关闭 Nagle 的等待，把是否立刻发送的决定权交给应用，这些开关与交互式延迟的取舍我在 [[Linux/网络协议栈与套接字/06 TCP 性能调优——拥塞控制、Nagle 与缓冲区优化|TCP 性能调优]] 里继续展开。

攒批开关的语义层次需要分清，`MSG_MORE` 是单次调用的提示，不会改变连接状态，`TCP_CORK` 会设置 `inet_sk(sk)->cork` 状态位，在 cork 期间 `tcp_push()` 会尽量等待发送队列凑满 MSS 再发，`TCP_NODELAY` 则关闭 Nagle 的延迟发送判断，三者可以组合，但 `TCP_CORK` 忘记取消时，缓冲区尾部的数据可能一直留在队列里，直到连接关闭或后续写入触发推送，协议封装场景使用它时一定要保证有对应的 uncork 路径。

关闭连接时缓冲区的语义最容易被忽略，默认的 `close()` 并不会阻塞等待对端确认，内核把 socket 标记为关闭并交给协议栈继续发送剩余数据与完成挥手，应用返回只代表文件描述符被释放；如果打开 `SO_LINGER` 且超时为零，`close()` 会发送 RST 并丢弃未发送的数据，若超时大于零，阻塞 socket 会在 close 中等待数据发送完成或超时返回错误。

`shutdown()` 与 `close()` 的区别在于关闭的是方向而不是对象，`shutdown(SHUT_WR)` 把 `sk_shutdown` 置上写方向关闭位并发送 FIN，读方向仍然可以继续，`shutdown(SHUT_RD)` 让后续 `recv()` 返回 0，两者都不释放文件描述符，`close()` 才释放对象并触发引用计数减少；`sk_shutdown` 同时影响 `tcp_sendmsg()` 的入口检查与 `tcp_recvmsg()` 的返回条件，应用做半关闭时一定要记住写方向关闭后不能再发数据，但可以继续读对端的剩余数据。

如果套接字所在进程已经退出但发送缓冲区还有未确认的数据，或者接收缓冲区仍有未读数据，连接会进入 orphan 或直接以 RST 收尾，`tcp_close()` 发现接收队列非空时会发送 RST 而不是正常挥手，对端可能来不及处理已经到达的应用数据，所以需要优雅关闭的服务通常先 `shutdown(SHUT_WR)` 声明不再发送，继续读取直到对端关闭，再 `close()`，`shutdown()` 只影响方向位 `sk_shutdown`，不会释放文件描述符。

`tcp_close()` 在关闭时还会根据 `sk_shutdown` 与接收队列状态选择路径，如果写方向已经关闭且没有待发送数据，连接可以直接推进到 FIN_WAIT 路径，如果接收队列里还有未读数据，内核会发送 RST 避免对端继续等待一个永远不会被读取的缓冲区，如果发送队列还有未确认数据，socket 会在 `SOCK_DEAD` 状态下继续由协议栈持有，直到数据发完或重传超时，这就是 orphan 对象的来源，也是应用「调用 close 返回很快」但内核里内存没有立刻释放的原因。

阻塞与超时的分岔可以压缩成一段循环伪代码，所有等待最终都落在这个模式上。

```c
/* 简化示意：tcp_recvmsg 的等待循环 */
while (1) {
    skb = 检查 sk_receive_queue 的队头;
    if (skb)
        goto copy_and_return;          /* 快路径：有数据立即返回 */
    if (nonblock)
        return -EAGAIN;                /* 分岔一：不等待 */
    if (设置了 SO_RCVTIMEO)
        设置剩余等待时间 timeo;        /* 分岔二：限时等待 */
    error = sk_wait_event(sk, &timeo, 条件满足);
    if (error)
        return error;                  /* 信号或超时被打断 */
    /* 被唤醒后回到循环开头重新检查，唤醒不等于有数据 */
}
```

这段循环是阻塞 IO 的骨架，`sk_wait_event()` 内部把进程挂到 `sk_sleep(sk)` 指向的等待队列、设置 `TASK_INTERRUPTIBLE`、调用 `schedule_timeout()`，醒来后检查条件，条件不满足就继续睡，信号到达时返回错误，超时后 `timeo` 耗尽，应用拿到已经拷贝的字节或 `EAGAIN`。

把阻塞 `recv()` 从睡眠到唤醒的过程画成时序图，等待队列与唤醒回调的作用就一目了然。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant App as 应用进程
    participant Sock as socket 层
    participant TCP as TCP 接收路径
    participant Soft as 软中断
    App->>Sock: recv(fd)
    Sock->>TCP: tcp_recvmsg 检查接收队列
    TCP-->>Sock: 队列为空
    Sock->>Sock: sk_wait_event 设置 TASK_INTERRUPTIBLE 并睡眠
    Soft->>TCP: 报文到达并按序入队
    TCP->>Sock: sk_data_ready 唤醒等待队列
    Sock-->>App: recv 返回并拷贝数据
```

如上图所示，唤醒动作由收包路径里的 `sk_data_ready()` 发起，等待者被唤醒后必须先重新检查接收队列，因为唤醒可能来自数据到达、信号或超时，`tcp_recvmsg()` 的循环把「检查条件、挂队列、睡眠、再检查」包在一起，这也是 epoll 回调复用的同一套机制。

`O_NONBLOCK` 与 `MSG_DONTWAIT` 让同一条路径在队列为空或缓冲区满时直接返回 `EAGAIN`，`EAGAIN` 与 `EWOULDBLOCK` 在 Linux 上数值相同，应用收到它时应回到事件循环等待可读或可写，而不是空转轮询，`sock_poll()` 与 `tcp_poll()` 根据队列状态与错误状态返回事件掩码，epoll 会在 `sk_data_ready`/`sk_write_space` 挂接的回调里被唤醒，下一篇讲 epoll 时会把这套回调机制完整展开。

超时模式介于阻塞与非阻塞之间，`SO_RCVTIMEO` 与 `SO_SNDTIMEO` 设置的时间以 `struct timeval` 传入，内核用 `sock_rcvtimeo()`/`sock_sndtimeo()` 转换成 jiffies 或纳秒余量交给等待函数，超时唤醒后若已经读到部分数据则返回已读字节数，若一个字节都没读到则返回 `EAGAIN`，发送侧同理，这种「部分成功」是流式套接字的常态，应用必须按返回值推进自己的缓冲区指针。

三种等待模式的行为可以放进一张小表对照。

| 模式 | 无数据或无空间时的行为 | 返回特征 | 典型场景 |
| :--- | :--- | :--- | :--- |
| 阻塞 | 挂等待队列进入可中断睡眠 | 等数据或信号打断 | 连接数可控的服务与工具 |
| 非阻塞 | 立即返回 | `EAGAIN` 或已读写字节数 | 事件驱动框架 |
| 超时 | 挂队列并限时等待 | 部分数据或 `EAGAIN` | 心跳与有界等待 |

发送与确认构成的反馈环可以画成下面这张图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    APP["应用 send()"] -->|"拷贝进 skb"| WQ["sk_write_queue"]
    WQ -->|"窗口允许时发送"| TX["tcp_transmit_skb 与重传队列"]
    TX -->|"ACK 确认"| CLEAN["tcp_clean_rtx_queue 释放 skb"]
    CLEAN -->|"sock_wfree 扣减 truesize"| WAKE["sk_write_space 唤醒写者"]
    WAKE --> APP
    WQ -->|"sk_stream_memory_free 为假"| WAIT["sk_stream_wait_memory<br/>阻塞睡眠或返回 EAGAIN"]
    WAIT --> WAKE
```

如上图所示，应用的 `send()` 写入发送队列后并不等待数据到达对端，它等待的是队列里出现空间，而这个空间由对端的 ACK 释放，**发送缓冲区的满只是把网络暂发不出去翻译成一次睡眠、一次 `EAGAIN` 或一次超时**。

最后补充错误与状态唤醒，连接失败、收到 RST 或超时判死时，内核把错误码写进 `sk_err` 并调用 `sk_error_report()`，等待者被唤醒后在下一次操作拿到错误，`getsockopt(SO_ERROR)` 会读走并清零 `sk_err`；连接完成三次握手时 `sk_state_change()` 唤醒等待 `connect()` 的进程，这些回调与 `sk_data_ready`、`sk_write_space` 一起构成 socket 层的通知面。

## 边界与观测：skmem、孤儿连接与缓冲区的代价

调大缓冲区是最容易想到也最容易做过的优化，缓冲区本身有三类代价，第一类是延迟，发送缓冲区里积压的数据要按链路速率排队，100 KB 的数据在 10 Mbps 链路上意味着约 80 毫秒的额外等待，交互式连接对此极其敏感。

第二类是内存，缓冲区额度是每条连接独立的承诺，额度乘以连接数就是内存，一万条连接每条多 1 MB 就是 10 GB，`tcp_mem` 被触线后内核反过来挤压所有连接，第三类是队头阻塞与重传放大，接收缓冲区越大、应用读得慢时积压越多，一旦丢包就要重传更多数据，三者共同的放大器都是连接数。

因此缓冲区调优的第一原则是大小服从 BDP、延迟目标与连接数约束，而不是越大越好，自动调节之所以按 BDP 与流量信号调节，正是因为它把这条原则内嵌进了算法，手动设置前应当先确认问题确实是 BDP 不足，而不是丢包、对端读取慢、软中断饱和或中间盒限速。

观测一条连接的缓冲状态最常用 `ss -tnm`，输出的 `skmem` 一行把内核字段摊开，`r` 与 `rb` 对应 `sk_rmem_alloc` 与 `sk_rcvbuf`，`t` 与 `tb` 对应 `sk_wmem_alloc` 与 `sk_sndbuf`，`f` 是 `sk_forward_alloc`，`w` 是 `sk_wmem_queued`，`o` 是 `sk_omem_alloc`，`bl` 是 backlog，`d` 是 sock drop，这些字段里最常被误读的是 `o`，它不是 orphan 连接数，orphan 是 `/proc/net/sockstat` 里的独立计数。

```bash
$ ss -tnm
State  Recv-Q  Send-Q  Local Address:Port  Peer Address:Port
ESTAB  0       0       10.0.0.5:8080       10.0.0.9:53112
	 skmem:(r0,rb131072,t0,tb2626560,f4096,w0,o0,bl0,d0)
```

上面输出里 `rb131072` 表示接收额度约 128 KB，`tb2626560` 表示发送额度已经自动涨到约 2.5 MB，`r` 与 `t` 是当前占用，`f4096` 是预分配的 forward 内存，`w0` 是发送队列中持久数据的占用，若 `t` 长期贴着 `tb` 而 `Send-Q` 不为零，说明发送侧被窗口或对端读取速度堵住，若 `r` 贴着 `rb` 且 `Recv-Q` 不为零，则说明应用读取不及时。

`ss -tni` 进一步给出 TCP 内部状态，包括 `cwnd`、`rtt`、`rto`、`retrans`、`rcv_space` 与窗口信息，`ss -s` 给出各状态连接总数，`ss -tanp` 能把连接映射到进程，`ss -lnt` 则能看监听队列的当前排队数与 backlog 上限，这些观测面与前面讲的字段一一对应，排障时先选对观测面比记更多命令更重要。

把 `ss -tni` 与 `ss -tnm` 的输出放在一起看，协议状态与缓冲区账本可以互相对照。

```bash
$ ss -tni
State  Recv-Q  Send-Q  Local Address:Port  Peer Address:Port
ESTAB  0       0       10.0.0.5:8080       10.0.0.9:53112
	 cubic wscale:7,7 rto:204 rtt:0.28/0.07 mss:1448 cwnd:10
	 bytes_acked:10240 bytes_received:2048 segs_out:28 segs_in:24
```

上面输出里的 `cwnd:10` 是当前拥塞窗口的 MSS 数，`rto:204` 是毫秒单位的重传超时，`rtt:0.28/0.07` 是当前 RTT 样本与偏差，`wscale:7,7` 是双方协商的窗口缩放因子，`bytes_acked` 与 `bytes_received` 反映了这条连接累计确认与接收的字节数，再配合 `ss -tnm` 的 `skmem` 就能判断一条连接的瓶颈是在窗口、缓冲区还是应用读取。

整机口径看 `/proc/net/sockstat`，`sockets: used` 是 socket 总数，`TCP: inuse orphan tw alloc mem` 分别给出在用 TCP socket 数、orphan 数、TIME_WAIT 数、已分配 TCP socket 数与 TCP 缓冲内存页数，`mem` 是与 `tcp_mem` 比较的直接依据，`orphan` 持续上涨说明应用在高频关闭连接而链路状态不佳，`tw` 与 `alloc` 的差值则能提示 TIME_WAIT 是否成为主要占用。

```bash
$ cat /proc/net/sockstat
sockets: used 412
TCP: inuse 21 orphan 0 tw 320 alloc 341 mem 128
UDP: inuse 6 mem 0
```

上面输出里的 `mem 128` 单位是页，按 4 KB 页计算约 512 KB 的 TCP 缓冲内存，`alloc 341` 与 `inuse 21` 加 `tw 320` 大致对应完整的 TCP 对象与 TIME_WAIT 轻量对象之和，`orphan 0` 说明当前没有已关闭但仍在协议栈里收尾的连接，若这个值长期升高，就要检查是不是有大量连接在未读数据或未确认数据尚未处理完时被关闭。

`/proc/net/sockstat`、`tcp_mem` 与 cgroup 的 `memory.stat` 是三层不同口径，前者按网络命名空间统计 TCP socket 内存，`tcp_mem` 限制这一层的全局额度，cgroup 的 `sock` 字段按 memcg 统计套接字缓冲区并受 `memory.max` 约束，容器里看到的内存与宿主机看到的 `tcp_mem` 不是同一本账，排查时需要同时对齐 memcg 与网络命名空间的归属。

orphan 与 TIME_WAIT 是 `/proc/net/sockstat` 里最容易被误读的两个字段，`orphan` 统计的是已经关闭但仍有未完成发送或重传的 socket 数，受 `tcp_max_orphans` 限制，超过之后内核可能直接丢弃新连接或提前释放；`tw` 统计的是 TIME_WAIT 状态的轻量对象数量，受 `tcp_max_tw_buckets` 限制，两者都不直接等于内存占用，但都能反映连接关闭路径是否健康。

`tcp_mem` 压力与 cgroup 内存压力也可能叠加，容器内 `memory.max` 触发回收时，内核会回收该 cgroup 的 Page Cache 与匿名页，套接字缓冲区属于 `sock` 记账，达到容器的内存上限时同样会被计入压力；宿主机层面的 `tcp_mem` 则以网络命名空间为单位统计所有连接，两者同时紧张时，应用会同时看到窗口收缩、发送等待与内存回收，排查时先确认是哪一层先触顶，再决定是调 `tcp_rmem`/`tcp_wmem`、`tcp_mem`，还是调整容器内存配额。

UDP 是理解缓冲区边界的一面镜子，UDP 没有滑动窗口、没有重传也没有流量控制，接收缓冲区满时新报文直接丢弃，应用侧没有任何背压信号，只能通过 `UdpRcvbufErrors` 或 `netstat -su` 看到丢包，`SO_RCVBUF` 的权重因此比 TCP 更高，`rmem_max`、`SO_RCVBUFFORCE`、`recvmmsg()` 批量收取与 `UDP_GRO` 是常用的应对手段，选择 UDP 就意味着把缓冲区管理与溢出监控从内核义务变成了应用义务。

UDP 的 `SO_RCVBUF` 同样遵循翻倍与锁定的规则，但它没有 TCP 的自动调节，也没有窗口通告来让对端减速，应用必须根据自己的处理能力显式设置缓冲区，或者引入应用层限速与丢包重传，QUIC 这类用户态协议把重传、拥塞控制与成批收发搬到了用户态，内核提供的 UDP GSO/GRO 与 `recvmmsg()`/`sendmmsg()` 只是让批量收发更省 CPU，可靠性与缓冲区策略仍然由应用自己负责。

百万连接的容量规划要分开算固定底座与动态缓冲，一条空闲 TCP 连接本身包含 `tcp_sock`、文件描述符、epoll 登记项等固定开销，通常在数 KB 量级；活跃连接的缓冲区由自动调节按流量扩张，空闲连接则保持在默认额度附近，真正不可行的是让每条连接都保持大缓冲，可行的方案是连接池、活跃度分层与 `tcp_mem` 兜底，把大缓冲留给真正需要 BDP 的少数连接。

容量估算时可以按三层相加，最底层是每个 socket 的 `struct sock` 与相关 slab 对象，中间是文件描述符表、epoll 登记项与用户态连接对象，最上层是动态的 skb 缓冲区，前两层是固定底座，第三层随流量与读取速度变化，做压测时如果只盯着 `ss` 里的 `skmem` 而忽略前两层，往往会低估百万连接场景下的总内存，反过来只算固定底座而忽略 `tcp_mem` 与动态缓冲，又会在流量上来后触发全局压力。

观测工具的分工可以收束为几句话，`ss` 给出某个时刻每条连接的快照，`/proc/net/sockstat` 与 `tcp_mem` 给出内存总量与阈值，`nstat` 给出累计错误与重传计数，`skmem` 把单连接的额度与占用对照起来，`/proc/slabinfo` 与 `ss -s` 给出对象数量，排查时先用总量判断是否触顶，再用单连接快照定位是哪一类连接、哪一方向、哪一条队列，完整的工具链可以对照 [[Linux/网络协议栈与套接字/09 网络性能诊断——从 ss 到 perf 与 eBPF 的全套工具链|网络性能诊断]]。

`nstat -az` 里与缓冲区相关的计数器值得单独记住，`TcpExtPruneCalled` 与 `TcpExtRcvCollapsed` 对应接收侧的裁剪与折叠，`TcpExtListenOverflows` 对应 accept 队列溢出，`TcpExtTCPTimeWaitOverflow` 对应 TIME_WAIT 条目溢出，`UdpRcvbufErrors` 对应 UDP 缓冲区溢出，`TcpExtTCPMemoryPressures` 则与 `tcp_mem` 压力相关，这些计数器是累计值，排查时看的是单位时间增量而不是绝对值，配合 `ss` 的快照才能判断当前是否仍在恶化。

最后一个边界是版本与场景，`SO_RCVBUF`/`SO_SNDBUF` 的翻倍与锁定语义在 5.x、6.x 内核里保持一致，`tcp_rmem`/`tcp_wmem` 的默认值随发行版与系统配置变化，`tcp_moderate_rcvbuf` 默认开启，`SO_RCVBUFFORCE` 需要特权，容器运行时与云厂商可能通过 sysctl 或 cgroup 改写这些值，线上调参前先读当前值并记录基线，才能判断一次改动究竟改变了哪一层。

**缓冲区不是越大越好，额度乘以连接数是内存，额度除以带宽是延迟。**

下一篇我们会顺着 `sk_data_ready()` 与 `sk_write_space()` 这两个回调走进 epoll，看一个进程如何同时等待上万条连接，以及就绪链表与红黑树怎样把等待从「每条连接一个线程」变成「一个事件循环」，在进入那篇之前，不妨先用 `ss -tnmi` 在自己的机器上读一条真实连接的账本与窗口，把这一篇的字段和真实数字对上号。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux socket 的内核对象结构与收发缓冲区机制，包括 fd 到 `struct sock` 的四级对象链、`sock_common` 到 `tcp_sock` 的嵌套层次、`truesize` 记账与 `sk_rmem_alloc`/`sk_wmem_alloc`、`SO_RCVBUF`/`SO_SNDBUF` 与自动调节、接收路径的入队与溢出、发送路径的等待与 ACK 释放，以及 `ss -tnm` 与 `/proc/net/sockstat` 的观测口径。

我们从四级对象链出发，看到 `struct file`、`struct socket` 与 `struct sock` 如何各自承担接口、协议族与连接状态的职责，也看到嵌套结构体怎样在没有虚表的情况下实现零开销的分层；接着我们把缓冲区还原成两条 skb 队列与一本以 truesize 为货币的账本，理解了额度、占用、预分配与全局 `tcp_mem` 如何共同守住内存边界。

在接收与发送两条路径上，我们看到压力方向正好相反，发送侧把网络拥塞翻译成应用的睡眠、`EAGAIN` 或超时，接收侧把应用读取慢翻译成通告窗口收缩与零窗口探测，而阻塞与非阻塞的分岔只发生在「没有数据或没有空间时谁负责等待」这一点上，数据路径本身完全一致。

**理解了对象与账本，才能把网络慢拆成窗口、缓冲区、等待队列与协议状态。**

在下一篇文章中，我会顺着 `sk_data_ready()` 与 `sk_write_space()` 的回调链走进 [[Linux/网络协议栈与套接字/04 epoll 深度解析——事件驱动 IO 的内核实现|epoll 深度解析]]，看看一个进程如何同时等待大量 socket，以及就绪事件如何从软中断一路送到应用的事件循环。

## 参考资料

1. W. Richard Stevens, Bill Fenner, Andrew M. Rudoff, *UNIX Network Programming, Volume 1: The Sockets Networking API*, 3rd Edition, Addison-Wesley, 2004.
2. W. Richard Stevens, *TCP/IP Illustrated, Volume 1: The Protocols*, 2nd Edition, Addison-Wesley, 2011.
3. Christian Benvenuti, *Understanding Linux Network Internals*, O'Reilly Media, 2005.
4. RFC 7323, *TCP Extensions for High Performance*, IETF, 2014: https://www.rfc-editor.org/rfc/rfc7323
5. Linux Kernel Documentation, *Networking*：`ip-sysctl.rst`、`scaling.rst`、`msg_zerocopy.rst`: https://docs.kernel.org/networking/
6. Linux man-pages：`socket(7)`、`tcp(7)`、`setsockopt(2)`、`recv(2)`、`send(2)`、`poll(2)`: https://www.kernel.org/doc/man-pages/
7. Brendan Gregg, *Systems Performance: Enterprise and the Cloud*, 2nd Edition, Pearson, 2020.
8. Linux Kernel 源码：`include/net/sock.h`、`include/net/tcp.h`、`net/core/sock.c`、`net/ipv4/tcp.c`、`net/ipv4/tcp_input.c`、`net/ipv4/tcp_output.c`、`net/ipv4/af_inet.c`: https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git
